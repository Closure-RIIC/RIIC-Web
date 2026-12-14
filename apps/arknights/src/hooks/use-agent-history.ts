"use client";

import { useEffect, useSyncExternalStore } from "react";
import type { UIMessage } from "ai";
import { cloudMessages } from "@riic/agent-core/memory/cloud-messages";
import { explicitPreferences, type Preference } from "@riic/agent-core/memory/preferences";
import { emptyAgentHistory, mergeAgentHistories, parseAgentHistory, restoreCloudHistory, updateAgentConversation, updateAgentConversationPreferences, type AgentConversationPreferences, type AgentHistory } from "@/agent-history";
import { useWebsiteSession } from "@/website-session";

// IndexedDB retains attachments and tool results without localStorage's small string quota.
const DATABASE = "riic-agent-history-v1";
const OBJECT_STORE = "accounts";
type Snapshot = { pendingMemory?: string[]; scope?: string; preferences?: Preference[]; cloudError?: boolean; ready: boolean; history: AgentHistory; error: boolean };
const initialSnapshot: Snapshot = { ready: false, history: emptyAgentHistory(), error: false };

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(OBJECT_STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("History database blocked"));
  });
}

async function readHistory(owner: string): Promise<AgentHistory> {
  const database = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const request = database.transaction(OBJECT_STORE).objectStore(OBJECT_STORE).get(owner);
      request.onsuccess = () => resolve(parseAgentHistory(request.result));
      request.onerror = () => reject(request.error);
    });
  } finally { database.close(); }
}

async function writeHistory(owner: string, history: AgentHistory): Promise<AgentHistory> {
  const database = await openDatabase();
  try {
    return await new Promise<AgentHistory>((resolve, reject) => {
      const transaction = database.transaction(OBJECT_STORE, "readwrite");
      const records = transaction.objectStore(OBJECT_STORE);
      const request = records.get(owner);
      let saved = history;
      request.onsuccess = () => {
        // Merge inside one transaction so another tab's conversation is not lost.
        const current = parseAgentHistory(request.result);
        saved = mergeAgentHistories(current, history);
        records.put(saved, owner);
      };
      transaction.oncomplete = () => resolve(saved);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally { database.close(); }
}

class AgentHistoryStore {
  private snapshot = initialSnapshot;
  private localKey?: string;
  private serverTurns = false;
  cloudVersion = (id: string) => this.serverTurns ? this.versions.get(id) ?? 0 : undefined;
  admitted = (id: string, version: number) => {
    if (!this.serverTurns || !Number.isSafeInteger(version) || version <= (this.versions.get(id) ?? 0)) return;
    this.versions.set(id, version);
    const history = this.snapshot.history;
    this.persist({ ...history, conversations: history.conversations.map(c =>
      c.id === id ? { ...c, cloudVersion: version } : c) });
  };
  private readonly blocked = new Set<string>();
  private readonly versions = new Map<string, number>();
  private uploads = Promise.resolve();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private async cloudPost(body: object) {
    const response = await fetch("/api/agent/cloud", {
      method: "POST", signal: AbortSignal.timeout(8000), headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, scope: this.snapshot.scope }),
    });
    if (!response.ok) throw new Error("cloud");
    return (await response.json()).data;
  }
  editPreference = async (key: string, value: string | null) => {
    if (!this.snapshot.scope || this.snapshot.pendingMemory?.includes(key)) return;
    const previous = this.snapshot.preferences?.find(p => p.key === key);
    const revision = previous?.revision ?? 0;
    const modeRevision = this.snapshot.preferences?.find(p => p.key === "memoryMode")?.revision ?? 0;
    const update = (entry: Preference | undefined, pending: boolean, failed = false) => {
      const others = this.snapshot.preferences?.filter(p => p.key !== key) ?? [];
      const keys = (this.snapshot.pendingMemory ?? []).filter(k => k !== key);
      this.publish({
        ...this.snapshot, preferences: entry ? [...others, entry] : others,
        pendingMemory: pending ? [...keys, key] : keys,
        cloudError: failed || this.snapshot.cloudError,
      });
    };
    // Reflect a pause immediately. Other edits cannot race the mode change.
    update({ key, value, revision }, true);
    try {
      const result = await this.cloudPost({ action: "memory", key, value, revision, modeRevision });
      if (!result.saved || result.revision !== revision + 1) throw new Error("stale");
      update({ key, value, revision: result.revision }, false);
    } catch { update(previous, false, true); }
  };
  remember = async (text: string) => {
    if (!this.snapshot.scope || this.snapshot.pendingMemory?.includes("memoryMode") || this.snapshot.preferences?.some(p => p.key === "memoryMode" && p.value === "off")) return;
    await Promise.all(explicitPreferences(text).map(({ key, value }) => this.editPreference(key, value)));
  };
  private listeners = new Set<() => void>();
  private loading: Promise<void> | undefined;
  private writes = Promise.resolve();
  private preferences = new Map<string, { value: AgentConversationPreferences; updatedAt: number }>();
  constructor(private owner: string | null) {}
  getSnapshot = () => this.snapshot;
  getServerSnapshot = () => initialSnapshot;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private publish(snapshot: Snapshot) {
    this.snapshot = snapshot;
    this.listeners.forEach((listener) => listener());
  }
  load = () => {
    this.loading ??= (async () => {
      try {
        const cloud = this.owner ? await fetch("/api/agent/cloud", { cache:"no-store", signal: AbortSignal.timeout(5000) })
          .then(async response => response.ok ? (await response.json()).data : null).catch(() => null) : null;
        const scope = cloud?.enabled && typeof cloud.scope === "string" ? cloud.scope : undefined;
        this.localKey = scope ? JSON.stringify([this.owner,scope]) : this.owner ?? undefined;
        this.serverTurns = !!scope && cloud?.serverTurns === true;
        const local = this.localKey ? await readHistory(this.localKey).catch(() => emptyAgentHistory()) : emptyAgentHistory();
        const remote = parseAgentHistory({version:1,conversations:cloud?.conversations});
        const history = scope ? restoreCloudHistory(local, remote, () => crypto.randomUUID()) : local;
        for (const entry of history.conversations) this.versions.set(entry.id, entry.cloudVersion ?? 0);
        // A document starts a fresh chat; saved conversations remain selectable.
        // Stores survive route changes and floating-panel toggles within this page.
        history.activeId = crypto.randomUUID();
        this.publish({ ready: true, history, scope, preferences:cloud?.preferences, cloudError: !!this.owner && !cloud, error:false });
      } catch {
        this.publish({ ready: true, history: { ...emptyAgentHistory(), activeId: crypto.randomUUID() }, error: true });
      }
    })();
    return this.loading;
  };
  private persist(history: AgentHistory) {
    this.publish({ ...this.snapshot, history });
    if (!this.owner) return;
    const owner = this.localKey ?? this.owner;
    // Queue writes so an older stream checkpoint can never overwrite a newer reply.
    this.writes = this.writes.then(() => writeHistory(owner, history)).then((saved) => {
      if (this.snapshot.history === history) this.publish({ ...this.snapshot, history: saved, error: false });
      else if (this.snapshot.error) this.publish({ ...this.snapshot, error: false });
    }).catch(() => this.publish({ ...this.snapshot, error: true }));
  }
  save = (id: string, messages: UIMessage[]) => {
    if (!this.snapshot.ready || !this.owner) return;
    const preference = this.preferences.get(id);
    const next = updateAgentConversation(this.snapshot.history, id, messages, Date.now(), preference?.value, preference?.updatedAt);
    if (next === this.snapshot.history) return;
    if (this.serverTurns) {
      const current = next.conversations.find(c => c.id === id);
      if (current) current.cloudVersion = this.cloudVersion(id);
    }
    this.persist(next);
    if (this.serverTurns || !this.snapshot.scope) return;
    const entry = next.conversations.find(c => c.id === id);
    if (!entry) return;
    clearTimeout(this.timers.get(id));
    this.timers.set(id, setTimeout(() => {
      this.timers.delete(id);
      const text = cloudMessages(entry.messages);
      if (!text.length || this.blocked.has(id)) return;
      // Serialize writes. Each checkpoint uses the preceding server revision
      // even when a slow response overlaps the next stream update.
      this.uploads = this.uploads.then(async () => {
        if (this.blocked.has(id)) return;
        const version = this.versions.get(id) ?? 0;
        const saved = await this.cloudPost({ action: "save", version,
          conversation: { id, title: entry.title, updatedAt: entry.updatedAt, messages: text.slice(-200) } });
        if (!saved.saved) {
          this.blocked.add(id);
          throw new Error("Concurrent edit");
        }
        const nextVersion = saved.version ?? version + 1;
        this.versions.set(id, nextVersion);
        const history = this.snapshot.history;
        this.persist({ ...history, conversations: history.conversations.map(c =>
          c.id === id ? { ...c, cloudVersion: nextVersion } : c) });
      }).catch(() => this.publish({ ...this.snapshot, cloudError: true }));
    }, 500));
  };
  setPreferences = (id: string, preferences: AgentConversationPreferences) => {
    const updatedAt = Date.now();
    this.preferences.set(id, { value: preferences, updatedAt });
    const next = updateAgentConversationPreferences(this.snapshot.history, id, preferences, updatedAt);
    if (next !== this.snapshot.history) this.persist(next);
  };
  select = (id: string) => {
    if (!this.snapshot.history.conversations.some((entry) => entry.id === id)) return;
    this.persist({ ...this.snapshot.history, activeId: id });
  };
  startNew = () => {
    if (!this.snapshot.ready) {
      void this.load().then(() => this.startNew());
      return;
    }
    this.persist({ ...this.snapshot.history, activeId: crypto.randomUUID() });
  };
  toggleExpanded = () => this.persist({ ...this.snapshot.history, expanded: !this.snapshot.history.expanded });
}

const stores = new Map<string | null, AgentHistoryStore>();
function getStore(owner: string | null) {
  let store = stores.get(owner);
  if (!store) { store = new AgentHistoryStore(owner); stores.set(owner, store); }
  return store;
}

export function useAgentHistory() {
  const { data, isPending } = useWebsiteSession();
  const owner = !isPending ? data?.user.id ?? null : null;
  const store = getStore(owner);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  useEffect(() => { void store.load(); }, [store]);
  return { ...snapshot, owner, store, ready: !isPending && snapshot.ready };
}
