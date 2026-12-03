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

export type DirectSyncErrorAction = "clear-session" | "clear-account-and-refresh" | "refresh-accounts" | "preserve";

/**
 * Decide how a direct manual `sync` failure should transition visible UI state:
 * - "clear-session": website session expired (401 AIC-AUTH-2008) -> clear all private state
 * - "clear-account-and-refresh": Skland account credential confirmed invalid (401 AIC-AUTH-2001 / bare 401)
 *   -> immediately clear that account's private state before refreshing accounts so a subsequent 429/error
 *      cannot leave stale private data on screen
 * - "refresh-accounts": confirmed unbound role (404 AIC-BOX-1101) -> keep visible view until live
 *   accounts/roles confirm removal
 * - "preserve": valid role with malformed detail/binding payload (422 AIC-BOX-1101), 429, 5xx,
 *   network, 403 origin, or local errors -> keep visible snapshot & active role selection
 */
export function classifyDirectSyncError(error: SklandErrorLike | null | undefined): DirectSyncErrorAction {
  if (!error) return "preserve";
  if (error.status === 401 && error.code === "AIC-AUTH-2008") return "clear-session";
  if (error.status === 401 && (!error.code || error.code === "AIC-AUTH-2001")) return "clear-account-and-refresh";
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

export interface SklandAccountLike {
  id: string;
}

export type SklandRoleLike = Pick<EndfieldRole, "serverId" | "roleId" | "isDefault">;

export interface SklandRecoveryController<TAccount extends SklandAccountLike, TRole extends SklandRoleLike> {
  isSklandError: (cause: unknown) => SklandErrorLike | null;
  getOwner: () => string;
  setOwner: (ownerKey: string) => void;
  getActiveAccountId: () => string;
  setActiveAccountId: (id: string) => void;
  getActiveSelected: () => string;
  setActiveSelected: (key: string) => void;
  hasSnapshot: () => boolean;
  setAccounts: (accounts: TAccount[]) => void;
  setRoles: (roles: TRole[]) => void;
  setLoginOpen: (open: boolean) => void;
  getSavedSelection: () => SavedSklandSelection;
  persistSelection: (id: string, role?: string) => void;
  clearSavedSelection: () => void;
  clearData: (resetReport?: boolean) => void;
  fetchAccounts: (signal: AbortSignal) => Promise<{ ownerKey: string; accounts: TAccount[] }>;
  fetchRoles: (accountId: string, signal: AbortSignal, force: boolean) => Promise<TRole[]>;
  loadSnapshot: (accountId: string, role: TRole, signal: AbortSignal, showDetails: boolean, force: boolean) => Promise<void>;
}

export function clearSklandSessionState<TAccount extends SklandAccountLike, TRole extends SklandRoleLike>(
  ctrl: SklandRecoveryController<TAccount, TRole>,
): void {
  ctrl.clearData(true);
  ctrl.setOwner("");
  ctrl.setAccounts([]);
  ctrl.setActiveAccountId("");
  ctrl.setRoles([]);
  ctrl.setActiveSelected("");
  ctrl.clearSavedSelection();
}

export function clearSklandAccountState<TAccount extends SklandAccountLike, TRole extends SklandRoleLike>(
  ctrl: SklandRecoveryController<TAccount, TRole>,
  accountId: string,
): void {
  ctrl.clearData(true);
  ctrl.setRoles([]);
  ctrl.setActiveSelected("");
  if (ctrl.getSavedSelection().accountId === accountId) ctrl.clearSavedSelection();
}

export function applyRecoveryAuthError<TAccount extends SklandAccountLike, TRole extends SklandRoleLike>(
  ctrl: SklandRecoveryController<TAccount, TRole>,
  accountId: string,
  cause: unknown,
  signal: AbortSignal,
): void {
  if (signal.aborted) return;
  const sklandError = ctrl.isSklandError(cause);
  if (!sklandError) return;
  const action = classifyRecoveryError(sklandError);
  if (action === "clear-session") clearSklandSessionState(ctrl);
  else if (action === "clear-account") clearSklandAccountState(ctrl, accountId);
}

export async function runInstallRolesFlow<TAccount extends SklandAccountLike, TRole extends SklandRoleLike>(
  ctrl: SklandRecoveryController<TAccount, TRole>,
  id: string,
  next: TRole[],
  signal: AbortSignal,
  options: { preferred?: string; showDetails?: boolean; force?: boolean; preserveCurrent?: boolean } = {},
): Promise<void> {
  if (signal.aborted) return;
  const resolved = resolveInstalledRole({
    roles: next,
    preferredRole: options.preferred,
    activeSelected: ctrl.getActiveSelected(),
    preserveCurrent: options.preserveCurrent ?? false,
  });
  if (resolved.clearExisting) ctrl.clearData(true);
  ctrl.setRoles(next);
  ctrl.setActiveSelected(resolved.selected);
  // Persist the server-confirmed role selection immediately so a cancelled/rate-limited
  // detail fetch cannot leave a vanished role in sessionStorage.
  ctrl.persistSelection(id, resolved.role ? resolved.selected : undefined);
  if (resolved.role) {
    await ctrl.loadSnapshot(id, resolved.role, signal, options.showDetails ?? true, options.force ?? false);
  }
}

export async function runRestoreAccountsFlow<TAccount extends SklandAccountLike, TRole extends SklandRoleLike>(
  ctrl: SklandRecoveryController<TAccount, TRole>,
  signal: AbortSignal,
  options: { preserve?: boolean; showDetails?: boolean; force?: boolean } = {},
): Promise<void> {
  let value: { ownerKey: string; accounts: TAccount[] };
  try {
    value = await ctrl.fetchAccounts(signal);
  } catch (cause) {
    const sklandError = !signal.aborted ? ctrl.isSklandError(cause) : null;
    if (sklandError && shouldClearAccountsOnError(sklandError)) {
      clearSklandSessionState(ctrl);
    }
    throw cause;
  }
  if (signal.aborted) return;
  const restored = resolveRestoredAccount({
    previousOwner: ctrl.getOwner(),
    previousAccountId: ctrl.getActiveAccountId(),
    previousSelected: ctrl.getActiveSelected(),
    ownerKey: value.ownerKey,
    accounts: value.accounts,
    saved: ctrl.getSavedSelection(),
  });
  ctrl.setOwner(value.ownerKey);
  ctrl.setAccounts(value.accounts);
  if (!restored.next) {
    ctrl.clearData(true);
    ctrl.setRoles([]);
    ctrl.setActiveSelected("");
    ctrl.setActiveAccountId("");
    ctrl.clearSavedSelection();
    ctrl.setLoginOpen(true);
    return;
  }
  if (options.preserve && restored.sameAccount && ctrl.hasSnapshot()) return;
  if (restored.clearExisting) {
    ctrl.clearData(restored.resetReport);
    ctrl.setRoles([]);
    ctrl.setActiveSelected("");
    ctrl.setActiveAccountId(restored.next.id);
    ctrl.persistSelection(restored.next.id, restored.preferredRole);
  }
  ctrl.setLoginOpen(false);
  try {
    const loaded = await ctrl.fetchRoles(restored.next.id, signal, options.force ?? false);
    await runInstallRolesFlow(ctrl, restored.next.id, loaded, signal, {
      preferred: restored.preferredRole,
      showDetails: options.showDetails ?? false,
      force: options.force ?? false,
      preserveCurrent: restored.sameAccount,
    });
  } catch (cause) {
    applyRecoveryAuthError(ctrl, restored.next.id, cause, signal);
    throw cause;
  }
}

export async function runDirectSyncFlow<TAccount extends SklandAccountLike, TRole extends SklandRoleLike>(
  ctrl: SklandRecoveryController<TAccount, TRole>,
  target: { accountId: string; role: TRole },
  signal: AbortSignal,
): Promise<void> {
  try {
    await ctrl.loadSnapshot(target.accountId, target.role, signal, true, true);
  } catch (cause) {
    if (signal.aborted) return;
    const sklandError = ctrl.isSklandError(cause);
    const action = sklandError ? classifyDirectSyncError(sklandError) : "preserve";
    if (action === "clear-session") {
      clearSklandSessionState(ctrl);
      throw cause;
    }
    if (action === "clear-account-and-refresh") {
      // Confirmed Skland credential invalidation: clear this account's private state before
      // refreshing accounts so a subsequent 429 or transient error cannot leave stale data visible.
      clearSklandAccountState(ctrl, target.accountId);
      await runRestoreAccountsFlow(ctrl, signal, { preserve: false, showDetails: true, force: true });
      return;
    }
    if (action === "refresh-accounts") {
      // Keep current snapshot/selection until live accounts/roles confirm removal,
      // and stay within the manual force-sync rate-limit buckets.
      await runRestoreAccountsFlow(ctrl, signal, { preserve: false, showDetails: true, force: true });
      return;
    }
    throw cause;
  }
}
