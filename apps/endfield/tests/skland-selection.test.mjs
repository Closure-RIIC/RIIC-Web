import assert from "node:assert/strict";
import test from "node:test";
import {
  applyRecoveryAuthError,
  classifyDirectSyncError,
  classifyRecoveryError,
  createSavedSelection,
  removeDisconnectedAccount,
  resolveInstalledRole,
  resolveManualSyncTarget,
  resolveRestoredAccount,
  runDirectSyncFlow,
  runRestoreAccountsFlow,
  shouldClearAccountsOnError,
  sklandRoleKey,
} from "../src/skland-selection.ts";

const accounts = [
  { id: "acct-a", label: "Account A", source: "endfield" },
  { id: "acct-b", label: "Account B", source: "endfield" },
];
const roles = [
  { roleId: "r1", serverId: "s1", isDefault: true },
  { roleId: "r2", serverId: "s1", isDefault: false },
];

test("same-account refresh preserves current snapshot and active selection over stale sessionStorage", () => {
  // User switched to acct-b / s1:r2, whose previous sync failed (sessionStorage still has acct-a / s1:r1).
  const restored = resolveRestoredAccount({
    previousOwner: "owner-1",
    previousAccountId: "acct-b",
    previousSelected: "s1:r2",
    ownerKey: "owner-1",
    accounts,
    saved: { ownerKey: "owner-1", accountId: "acct-a", role: "s1:r1" },
  });
  assert.equal(restored.next?.id, "acct-b");
  assert.equal(restored.sameOwner, true);
  assert.equal(restored.sameAccount, true);
  assert.equal(restored.clearExisting, false);
  assert.equal(restored.resetReport, false);
  assert.equal(restored.preferredRole, "s1:r2");

  const installed = resolveInstalledRole({
    roles,
    preferredRole: restored.preferredRole,
    activeSelected: "s1:r2",
    preserveCurrent: restored.sameAccount,
  });
  assert.equal(installed.selected, sklandRoleKey(roles[1]));
  assert.equal(installed.clearExisting, false);
});

test("switching owner, removing active account, or losing active role clears stale snapshot", () => {
  const ownerChanged = resolveRestoredAccount({
    previousOwner: "owner-1",
    previousAccountId: "acct-a",
    previousSelected: "s1:r1",
    ownerKey: "owner-2",
    accounts,
    saved: { ownerKey: "owner-2", accountId: "acct-b", role: "s1:r2" },
  });
  assert.equal(ownerChanged.next?.id, "acct-b");
  assert.equal(ownerChanged.sameOwner, false);
  assert.equal(ownerChanged.sameAccount, false);
  assert.equal(ownerChanged.clearExisting, true);
  assert.equal(ownerChanged.resetReport, true);
  assert.equal(ownerChanged.preferredRole, "s1:r2");

  const accountRemoved = resolveRestoredAccount({
    previousOwner: "owner-1",
    previousAccountId: "acct-gone",
    previousSelected: "s1:r1",
    ownerKey: "owner-1",
    accounts,
    saved: { ownerKey: "owner-1", accountId: "acct-a", role: "s1:r1" },
  });
  assert.equal(accountRemoved.next?.id, "acct-a");
  assert.equal(accountRemoved.sameAccount, false);
  assert.equal(accountRemoved.clearExisting, true);
  assert.equal(accountRemoved.resetReport, true);

  const roleVanished = resolveInstalledRole({
    roles: [roles[0]],
    preferredRole: "s1:r2",
    activeSelected: "s1:r2",
    preserveCurrent: true,
  });
  assert.equal(roleVanished.selected, "s1:r1");
  assert.equal(roleVanished.clearExisting, true);

  const emptyRoles = resolveInstalledRole({
    roles: [],
    preferredRole: "s1:r1",
    activeSelected: "s1:r1",
    preserveCurrent: true,
  });
  assert.equal(emptyRoles.role, null);
  assert.equal(emptyRoles.selected, "");
  assert.equal(emptyRoles.clearExisting, true);
});

test("initial load uses saved selection without resetting persisted workspace sync report", () => {
  const initial = resolveRestoredAccount({
    previousOwner: "",
    previousAccountId: "",
    previousSelected: "",
    ownerKey: "owner-1",
    accounts,
    saved: { ownerKey: "owner-1", accountId: "acct-b", role: "s1:r2" },
  });
  assert.equal(initial.next?.id, "acct-b");
  assert.equal(initial.sameOwner, false);
  assert.equal(initial.sameAccount, false);
  assert.equal(initial.clearExisting, true);
  assert.equal(initial.resetReport, false);
  assert.equal(initial.preferredRole, "s1:r2");
});

test("manual Sync data targets the active role directly when loaded and falls back otherwise", () => {
  const direct = resolveManualSyncTarget({ accountId: "acct-b", selected: "s1:r2", roles });
  assert.deepEqual(direct, { accountId: "acct-b", role: roles[1] });
  assert.equal(resolveManualSyncTarget({ accountId: "", selected: "s1:r2", roles }), null);
  assert.equal(resolveManualSyncTarget({ accountId: "acct-b", selected: "", roles }), null);
  assert.equal(resolveManualSyncTarget({ accountId: "acct-b", selected: "s1:missing", roles }), null);
});

test("persisted selection on explicit account/role switch survives failed sync and page remount", () => {
  // User explicitly switches to acct-b (sync fails/cancels before loadSnapshot finishes), then leaves and remounts /skland.
  const savedAfterAccountSwitch = createSavedSelection({ ownerKey: "owner-1", accountId: "acct-b" });
  assert.deepEqual(savedAfterAccountSwitch, { ownerKey: "owner-1", accountId: "acct-b" });
  const remountedAccount = resolveRestoredAccount({
    previousOwner: "",
    previousAccountId: "",
    previousSelected: "",
    ownerKey: "owner-1",
    accounts,
    saved: savedAfterAccountSwitch,
  });
  assert.equal(remountedAccount.next?.id, "acct-b");
  assert.equal(remountedAccount.preferredRole, undefined);

  // User explicitly switches to role s1:r2 on acct-b (sync fails/cancels), then remounts /skland.
  const savedAfterRoleSwitch = createSavedSelection({ ownerKey: "owner-1", accountId: "acct-b", role: "s1:r2" });
  assert.deepEqual(savedAfterRoleSwitch, { ownerKey: "owner-1", accountId: "acct-b", role: "s1:r2" });
  const remountedRoleAccount = resolveRestoredAccount({
    previousOwner: "",
    previousAccountId: "",
    previousSelected: "",
    ownerKey: "owner-1",
    accounts,
    saved: savedAfterRoleSwitch,
  });
  assert.equal(remountedRoleAccount.next?.id, "acct-b");
  assert.equal(remountedRoleAccount.preferredRole, "s1:r2");
  const installed = resolveInstalledRole({
    roles,
    preferredRole: remountedRoleAccount.preferredRole,
    activeSelected: "",
    preserveCurrent: false,
  });
  assert.equal(installed.selected, "s1:r2");
});

test("disconnecting an account removes it and flags stale saved selection immediately", () => {
  const removed = removeDisconnectedAccount(accounts, "acct-a", { ownerKey: "owner-1", accountId: "acct-a", role: "s1:r1" });
  assert.deepEqual(removed.accounts.map(a => a.id), ["acct-b"]);
  assert.equal(removed.clearSaved, true);
  // After disconnect clears activeAccountId/roles, manual sync must not target an empty accountId.
  assert.equal(resolveManualSyncTarget({ accountId: "", selected: "", roles: [] }), null);

  const untouchedSaved = removeDisconnectedAccount(accounts, "acct-a", { ownerKey: "owner-1", accountId: "acct-b", role: "s1:r2" });
  assert.equal(untouchedSaved.clearSaved, false);
});

test("accounts endpoint errors clear private state only on confirmed identity 401 codes, never on 403 origin/transport errors", () => {
  assert.equal(shouldClearAccountsOnError({ status: 401, code: "AIC-AUTH-2008" }), true);
  assert.equal(shouldClearAccountsOnError({ status: 401, code: "AIC-AUTH-2001" }), true);
  assert.equal(shouldClearAccountsOnError({ status: 401 }), true);
  assert.equal(shouldClearAccountsOnError({ status: 403, code: "AIC-AUTH-2002" }), false);
  assert.equal(shouldClearAccountsOnError({ status: 403, code: "AIC-AUTH-2009" }), false);
  assert.equal(shouldClearAccountsOnError({ status: 429, code: "AIC-RATE-6001" }), false);
  assert.equal(shouldClearAccountsOnError({ status: 500, code: "AIC-SYS-5000" }), false);
  assert.equal(shouldClearAccountsOnError({ status: 0 }), false);
});

test("direct manual sync errors distinguish expired website session, expired Skland account, confirmed unbound role (404), valid-role malformed details (422), and transient failures", () => {
  assert.equal(classifyDirectSyncError({ status: 401, code: "AIC-AUTH-2008" }), "clear-session");
  assert.equal(classifyDirectSyncError({ status: 401, code: "AIC-AUTH-2001" }), "clear-account-and-refresh");
  assert.equal(classifyDirectSyncError({ status: 401 }), "clear-account-and-refresh");
  // Confirmed unbound role (404 AIC-BOX-1101) refreshes live roles; valid role B with malformed details (422 AIC-BOX-1101) preserves B.
  assert.equal(classifyDirectSyncError({ status: 404, code: "AIC-BOX-1101" }), "refresh-accounts");
  assert.equal(classifyDirectSyncError({ status: 422, code: "AIC-BOX-1101" }), "preserve");
  assert.equal(classifyDirectSyncError({ status: 429, code: "AIC-RATE-6001" }), "preserve");
  assert.equal(classifyDirectSyncError({ status: 500, code: "AIC-SYS-5000" }), "preserve");
  assert.equal(classifyDirectSyncError({ status: 502, code: "AIC-SYS-5000" }), "preserve");
  assert.equal(classifyDirectSyncError({ status: 403, code: "AIC-AUTH-2002" }), "preserve");
  assert.equal(classifyDirectSyncError({ status: 0 }), "preserve");
  assert.equal(classifyDirectSyncError(null), "preserve");

  // During non-destructive recovery, keeping activeSelected ("s1:r2") preserves B if B is still in server roles,
  // and clears/switches to A only when B is confirmed absent from the refreshed server role list.
  const stillHasB = resolveInstalledRole({ roles, preferredRole: "s1:r2", activeSelected: "s1:r2", preserveCurrent: true });
  assert.equal(stillHasB.selected, "s1:r2");
  assert.equal(stillHasB.clearExisting, false);

  const bRemoved = resolveInstalledRole({ roles: [roles[0]], preferredRole: "s1:r2", activeSelected: "s1:r2", preserveCurrent: true });
  assert.equal(bRemoved.selected, "s1:r1");
  assert.equal(bRemoved.clearExisting, true);
  // Confirmed replacement role immediately produces an updated selection without waiting for sync to finish.
  assert.deepEqual(
    createSavedSelection({ ownerKey: "owner-1", accountId: "acct-a", role: bRemoved.selected }),
    { ownerKey: "owner-1", accountId: "acct-a", role: "s1:r1" },
  );
});

test("recovery chain errors clear website session on AIC-AUTH-2008, clear only the account on AIC-AUTH-2001/bare 401, and preserve view on non-identity failures", () => {
  assert.equal(classifyRecoveryError({ status: 401, code: "AIC-AUTH-2008" }), "clear-session");
  assert.equal(classifyRecoveryError({ status: 401, code: "AIC-AUTH-2001" }), "clear-account");
  assert.equal(classifyRecoveryError({ status: 401 }), "clear-account");
  assert.equal(classifyRecoveryError({ status: 403, code: "AIC-AUTH-2002" }), "preserve");
  assert.equal(classifyRecoveryError({ status: 403, code: "AIC-AUTH-2009" }), "preserve");
  assert.equal(classifyRecoveryError({ status: 404, code: "AIC-BOX-1101" }), "preserve");
  assert.equal(classifyRecoveryError({ status: 422, code: "AIC-BOX-1101" }), "preserve");
  assert.equal(classifyRecoveryError({ status: 429, code: "AIC-RATE-6001" }), "preserve");
  assert.equal(classifyRecoveryError({ status: 500, code: "AIC-SYS-5000" }), "preserve");
  assert.equal(classifyRecoveryError({ status: 0 }), "preserve");
  assert.equal(classifyRecoveryError(null), "preserve");
});

class FakeSklandError extends Error {
  constructor(status, code) {
    super(code ?? `HTTP ${status}`);
    this.status = status;
    this.code = code;
  }
}

function createHarness(handlers) {
  const state = {
    owner: "owner-1",
    accounts: [...accounts],
    activeAccountId: "acct-b",
    roles: [...roles],
    activeSelected: "s1:r2",
    snapshot: { roleId: "r2", label: "B snapshot" },
    reportCleared: false,
    loginOpen: false,
    saved: { ownerKey: "owner-1", accountId: "acct-b", role: "s1:r2" },
    calls: [],
  };
  const ctrl = {
    isSklandError: cause => (cause instanceof FakeSklandError ? cause : null),
    getOwner: () => state.owner,
    setOwner: value => { state.owner = value; },
    getActiveAccountId: () => state.activeAccountId,
    setActiveAccountId: value => { state.activeAccountId = value; },
    getActiveSelected: () => state.activeSelected,
    setActiveSelected: value => { state.activeSelected = value; },
    hasSnapshot: () => Boolean(state.snapshot),
    setAccounts: value => { state.accounts = value; },
    setRoles: value => { state.roles = value; },
    setLoginOpen: value => { state.loginOpen = value; },
    getSavedSelection: () => state.saved ?? {},
    persistSelection: (id, role) => {
      const next = createSavedSelection({ ownerKey: state.owner, accountId: id, role });
      if (next) state.saved = next;
    },
    clearSavedSelection: () => { state.saved = null; },
    clearData: resetReport => {
      state.snapshot = null;
      if (resetReport) state.reportCleared = true;
    },
    fetchAccounts: async signal => {
      state.calls.push(["accounts"]);
      return handlers.fetchAccounts(signal);
    },
    fetchRoles: async (accountId, signal, force) => {
      state.calls.push(["roles", accountId, force]);
      return handlers.fetchRoles(accountId, signal, force);
    },
    loadSnapshot: async (accountId, role, signal, showDetails, force) => {
      state.calls.push(["sync", accountId, sklandRoleKey(role), force]);
      const snap = await handlers.loadSnapshot(accountId, role, signal, showDetails, force);
      state.snapshot = snap;
      ctrl.persistSelection(accountId, sklandRoleKey(role));
    },
  };
  return { state, ctrl };
}

test("direct sync 401 AIC-AUTH-2001 clears expired account immediately even when subsequent recovery roles returns 429, while keeping website session and other accounts", async () => {
  const { state, ctrl } = createHarness({
    loadSnapshot: async () => { throw new FakeSklandError(401, "AIC-AUTH-2001"); },
    fetchAccounts: async () => ({ ownerKey: "owner-1", accounts: [...accounts] }),
    fetchRoles: async () => { throw new FakeSklandError(429, "AIC-RATE-6001"); },
  });
  await assert.rejects(
    runDirectSyncFlow(ctrl, { accountId: "acct-b", role: roles[1] }, new AbortController().signal),
    error => error instanceof FakeSklandError && error.status === 429,
  );
  assert.deepEqual(state.calls, [
    ["sync", "acct-b", "s1:r2", true],
    ["accounts"],
    ["roles", "acct-b", true],
  ]);
  assert.equal(state.snapshot, null, "stale private snapshot of revoked account must be cleared despite later 429");
  assert.equal(state.reportCleared, true);
  assert.deepEqual(state.roles, [], "stale roles of revoked account must be cleared");
  assert.equal(state.activeSelected, "", "stale selected role of revoked account must be cleared");
  assert.equal(state.saved, null, "saved selection pointing to revoked account must be cleared");
  assert.equal(state.owner, "owner-1", "website session must remain intact");
  assert.deepEqual(state.accounts.map(a => a.id), ["acct-a", "acct-b"], "other accounts must remain accessible");
});

test("direct sync 404 unbound role keeps B visible if recovery roles fails with 429, and updates sessionStorage immediately to replacement role A once roles confirms B vanished", async () => {
  // Case 1: 404 -> accounts([acct-b]) -> roles(429) preserves B's snapshot & selection until list confirms removal.
  const rateLimited = createHarness({
    loadSnapshot: async () => { throw new FakeSklandError(404, "AIC-BOX-1101"); },
    fetchAccounts: async () => ({ ownerKey: "owner-1", accounts: [...accounts] }),
    fetchRoles: async () => { throw new FakeSklandError(429, "AIC-RATE-6001"); },
  });
  await assert.rejects(
    runDirectSyncFlow(rateLimited.ctrl, { accountId: "acct-b", role: roles[1] }, new AbortController().signal),
    error => error instanceof FakeSklandError && error.status === 429,
  );
  assert.deepEqual(rateLimited.state.snapshot, { roleId: "r2", label: "B snapshot" });
  assert.equal(rateLimited.state.activeSelected, "s1:r2");
  assert.deepEqual(rateLimited.state.saved, { ownerKey: "owner-1", accountId: "acct-b", role: "s1:r2" });

  // Case 2: 404 -> accounts([acct-b]) -> roles([role A]) -> sync(A, 429) clears B and immediately saves A in sessionStorage.
  let syncAttempt = 0;
  const replaced = createHarness({
    loadSnapshot: async () => {
      syncAttempt++;
      if (syncAttempt === 1) throw new FakeSklandError(404, "AIC-BOX-1101");
      throw new FakeSklandError(429, "AIC-RATE-6001");
    },
    fetchAccounts: async () => ({ ownerKey: "owner-1", accounts: [...accounts] }),
    fetchRoles: async () => [roles[0]],
  });
  await assert.rejects(
    runDirectSyncFlow(replaced.ctrl, { accountId: "acct-b", role: roles[1] }, new AbortController().signal),
    error => error instanceof FakeSklandError && error.status === 429,
  );
  assert.equal(replaced.state.snapshot, null);
  assert.equal(replaced.state.activeSelected, "s1:r1");
  assert.deepEqual(replaced.state.saved, { ownerKey: "owner-1", accountId: "acct-b", role: "s1:r1" });
});

test("recovery chain clears entire website session on mid-flow 401 AIC-AUTH-2008 and clears saved selection when accounts list becomes empty", async () => {
  const sessionExpired = createHarness({
    loadSnapshot: async () => { throw new FakeSklandError(404, "AIC-BOX-1101"); },
    fetchAccounts: async () => ({ ownerKey: "owner-1", accounts: [...accounts] }),
    fetchRoles: async () => { throw new FakeSklandError(401, "AIC-AUTH-2008"); },
  });
  await assert.rejects(
    runDirectSyncFlow(sessionExpired.ctrl, { accountId: "acct-b", role: roles[1] }, new AbortController().signal),
    error => error instanceof FakeSklandError && error.code === "AIC-AUTH-2008",
  );
  assert.equal(sessionExpired.state.owner, "");
  assert.deepEqual(sessionExpired.state.accounts, []);
  assert.equal(sessionExpired.state.activeAccountId, "");
  assert.equal(sessionExpired.state.snapshot, null);
  assert.equal(sessionExpired.state.saved, null);

  const emptyAccounts = createHarness({
    fetchAccounts: async () => ({ ownerKey: "owner-1", accounts: [] }),
    fetchRoles: async () => { throw new Error("should not fetch roles when accounts is empty"); },
    loadSnapshot: async () => { throw new Error("should not sync when accounts is empty"); },
  });
  await runRestoreAccountsFlow(emptyAccounts.ctrl, new AbortController().signal);
  assert.equal(emptyAccounts.state.snapshot, null);
  assert.deepEqual(emptyAccounts.state.roles, []);
  assert.equal(emptyAccounts.state.activeAccountId, "");
  assert.equal(emptyAccounts.state.activeSelected, "");
  assert.equal(emptyAccounts.state.saved, null);
  assert.equal(emptyAccounts.state.loginOpen, true);
});

test("disconnect 401 applies recovery auth error handling for both account-scoped and session-scoped failures", () => {
  const accountExpired = createHarness();
  const signal = new AbortController().signal;
  applyRecoveryAuthError(accountExpired.ctrl, "acct-b", new FakeSklandError(401, "AIC-AUTH-2001"), signal);
  assert.equal(accountExpired.state.snapshot, null);
  assert.deepEqual(accountExpired.state.roles, []);
  assert.equal(accountExpired.state.activeSelected, "");
  assert.equal(accountExpired.state.saved, null);
  assert.equal(accountExpired.state.owner, "owner-1");

  const sessionExpired = createHarness();
  applyRecoveryAuthError(sessionExpired.ctrl, "acct-b", new FakeSklandError(401, "AIC-AUTH-2008"), signal);
  assert.equal(sessionExpired.state.owner, "");
  assert.deepEqual(sessionExpired.state.accounts, []);
  assert.equal(sessionExpired.state.activeAccountId, "");
  assert.equal(sessionExpired.state.snapshot, null);
  assert.equal(sessionExpired.state.saved, null);
});
