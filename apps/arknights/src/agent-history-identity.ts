import type { AgentHistoryStore } from "./hooks/use-agent-history";

// The workbench must invalidate a previous account synchronously, even when
// the agent UI and its IndexedDB implementation have not been loaded yet.
export const stores = new Map<string | null, AgentHistoryStore>();
const initialIdentity = { key: "", owner: null as string | null, scopeKey: undefined as string | undefined };
let identity = initialIdentity;
const listeners = new Set<() => void>();
export function subscribeIdentity(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const readIdentity = () => identity;
export const serverIdentity = () => initialIdentity;

export function agentHistoryScopeKey(owner: string, role?: { channelName: string; uid: string }) {
  return JSON.stringify([owner, "arknights", role?.channelName ?? "unbound", role?.uid ?? "unbound"]);
}

export function switchAgentHistoryIdentity(key: string, owner: string | null, scopeKey: string | undefined, beforeSwitch: () => void) {
  if (key === identity.key && owner === identity.owner && scopeKey === identity.scopeKey) return;
  beforeSwitch();
  identity = { key, owner, scopeKey };
  for (const store of stores.values()) store.dispose();
  stores.clear();
  listeners.forEach(listener => listener());
}

export function resetActiveAgentConversation() {
  stores.get(identity.owner)?.startNew();
}
