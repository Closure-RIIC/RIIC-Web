import type { EndfieldRole } from "@riic/endfield-skland/model";

export type SavedSklandSelection = { accountId?: string; role?: string; ownerKey?: string };

export const sklandRoleKey = (role: Pick<EndfieldRole, "serverId" | "roleId">) => `${role.serverId}:${role.roleId}`;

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
