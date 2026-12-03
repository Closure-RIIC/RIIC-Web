import type { EndfieldRole } from "@riic/endfield-skland/model";

export type SavedSklandSelection = { accountId?: string; role?: string; ownerKey?: string };
export type SklandErrorLike = { status?: number; code?: string };

export const sklandRoleKey = (role: Pick<EndfieldRole, "serverId" | "roleId">) => `${role.serverId}:${role.roleId}`;

/**
 * Only confirmed identity/session expiration (401 AIC-AUTH-2008 / AIC-AUTH-2001 or bare 401)
 * may clear private page state after `/api/skland/accounts` fails.
 * Non-identity errors such as 403 AIC-AUTH-2002 (invalid origin/transport) keep the current view.
 */
export function shouldClearAccountsOnError(error: SklandErrorLike | null | undefined): boolean {
  if (!error || error.status !== 401) return false;
  return !error.code || error.code === "AIC-AUTH-2008" || error.code === "AIC-AUTH-2001";
}

/**
 * Decide how a direct manual `sync` failure should transition visible UI state:
 * - "clear-session": website session expired (AIC-AUTH-2008) -> clear all private state
 * - "refresh-accounts": Skland account expired (AIC-AUTH-2001 / bare 401) or confirmed
 *   unbound role (404 AIC-BOX-1101) -> verify live accounts/roles before replacing view
 * - "preserve": valid role with malformed detail payload (422 AIC-BOX-1101), 429, 5xx,
 *   network, 403 origin, or local errors -> keep visible snapshot & active role selection
 */
export function classifyDirectSyncError(error: SklandErrorLike | null | undefined): "clear-session" | "refresh-accounts" | "preserve" {
  if (!error) return "preserve";
  if (error.code === "AIC-AUTH-2008") return "clear-session";
  if (error.code === "AIC-AUTH-2001" || (error.status === 401 && !error.code)) return "refresh-accounts";
  if (error.code === "AIC-BOX-1101" && error.status === 404) return "refresh-accounts";
  return "preserve";
}

/**
 * Decide how an error during account/role recovery (`roles` or subsequent `sync`)
 * should transition visible UI state:
 * - "clear-session": website session expired (401 AIC-AUTH-2008) -> clear all private state
 * - "clear-account": Skland account credential confirmed invalid (401 AIC-AUTH-2001 / bare 401)
 *   -> clear that account's snapshot, roles, active role and matching saved selection
 * - "preserve": 403 origin/transport, 429, 5xx, 422, or network errors -> keep visible view
 */
export function classifyRecoveryError(error: SklandErrorLike | null | undefined): "clear-session" | "clear-account" | "preserve" {
  if (!error || error.status !== 401) return "preserve";
  if (error.code === "AIC-AUTH-2008") return "clear-session";
  if (!error.code || error.code === "AIC-AUTH-2001") return "clear-account";
  return "preserve";
}

export function createSavedSelection(input: { ownerKey: string; accountId: string; role?: string }): SavedSklandSelection | null {
  if (!input.ownerKey || !input.accountId) return null;
  return {
    accountId: input.accountId,
    ...(input.role ? { role: input.role } : {}),
    ownerKey: input.ownerKey,
  };
}

/**
 * When the user already has an active account and role loaded, manual Sync data
 * should directly invoke force-sync so it passes through the force rate limiter
 * without hitting upstream `roles` first.
 */
export function resolveManualSyncTarget<TRole extends Pick<EndfieldRole, "serverId" | "roleId">>(input: {
  accountId: string;
  selected: string;
  roles: readonly TRole[];
}) {
  if (!input.accountId || !input.selected) return null;
  const role = input.roles.find(item => sklandRoleKey(item) === input.selected) ?? null;
  return role ? { accountId: input.accountId, role } : null;
}

export function removeDisconnectedAccount<TAccount extends { id: string }>(
  accounts: readonly TAccount[],
  disconnectedId: string,
  saved: SavedSklandSelection,
) {
  return {
    accounts: accounts.filter(account => account.id !== disconnectedId),
    clearSaved: saved.accountId === disconnectedId,
  };
}

/**
 * Resolve which account and role a refresh/restore should target, and whether
 * the currently displayed snapshot must be cleared before fetching.
 *
 * Refreshing the same owner and active account preserves the visible snapshot
 * until the new response arrives (preventing blank screens on error/429/cancel)
 * and prefers the live in-memory selection over sessionStorage.
 */
export function resolveRestoredAccount<TAccount extends { id: string }>(input: {
  previousOwner: string;
  previousAccountId: string;
  previousSelected: string;
  ownerKey: string;
  accounts: readonly TAccount[];
  saved: SavedSklandSelection;
}) {
  const sameOwner = input.previousOwner !== "" && input.previousOwner === input.ownerKey;
  const savedAccount = input.saved.ownerKey === input.ownerKey ? input.saved.accountId : undefined;
  const preferredAccount = (sameOwner && input.previousAccountId) || savedAccount;
  const next = input.accounts.find(account => account.id === preferredAccount) ?? input.accounts[0] ?? null;
  const sameAccount = sameOwner && next !== null && next.id === input.previousAccountId;
  const savedRole = next && input.saved.accountId === next.id && input.saved.ownerKey === input.ownerKey ? input.saved.role : undefined;
  const preferredRole = sameAccount && input.previousSelected ? input.previousSelected : savedRole;
  const resetReport = !next || (!sameAccount && input.previousOwner !== "" && (!sameOwner || input.previousAccountId !== ""));
  return {
    next,
    sameOwner,
    sameAccount,
    clearExisting: !sameAccount,
    resetReport,
    preferredRole,
  };
}

export function resolveInstalledRole<TRole extends Pick<EndfieldRole, "serverId" | "roleId" | "isDefault">>(input: {
  roles: readonly TRole[];
  preferredRole?: string;
  activeSelected: string;
  preserveCurrent: boolean;
}) {
  const role = input.roles.find(item => sklandRoleKey(item) === input.preferredRole)
    ?? input.roles.find(item => item.isDefault)
    ?? input.roles[0]
    ?? null;
  const selected = role ? sklandRoleKey(role) : "";
  const clearExisting = !selected || (input.preserveCurrent && selected !== input.activeSelected);
  return { role, selected, clearExisting };
}
