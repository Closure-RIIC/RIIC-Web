"use client";

import { useEffect, useSyncExternalStore } from "react";
import type { UIMessage } from "ai";
import { emptyAgentHistory, mergeAgentHistories, parseAgentHistory, updateAgentConversation, updateAgentConversationPreferences, type AgentConversationPreferences, type AgentHistory } from "@/agent-history";
import { useWebsiteSession } from "@/website-session";

// IndexedDB retains attachments and tool results without localStorage's small string quota.
const DATABASE = "riic-agent-history-v1";
const OBJECT_STORE = "accounts";
type Preference = { key: string; value: string | null; revision: number };
type Snapshot = { scope?: string; preferences?: Preference[]; cloudError?: boolean; ready: boolean; history: AgentHistory; error: boolean };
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
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private async cloudPost(body: object) {
    const response = await fetch("/api/agent/cloud", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, scope: this.snapshot.scope }),
    });
    if (!response.ok) throw new Error("cloud");
    return (await response.json()).data;
  }
  editPreference = async (key: string, value: string | null) => {
    const revision = this.snapshot.preferences?.find(p => p.key === key)?.revision ?? 0;
    try {
      const result = await this.cloudPost({ action: "memory", key, value, revision });
      if (!result.saved) throw new Error("stale");
      const others = this.snapshot.preferences?.filter(p => p.key !== key) ?? [];
      this.publish({ ...this.snapshot, preferences: [...others,{key,value,revision: result.revision}], cloudError:false });
    } catch { this.publish({ ...this.snapshot, cloudError:true }); }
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
        const local = this.localKey ? await readHistory(this.localKey).catch(() => emptyAgentHistory()) : emptyAgentHistory();
        const remote = parseAgentHistory({version:1,conversations:cloud?.conversations});
        const history = scope ? mergeAgentHistories(remote,local) : local;
        if (scope) for (const entry of history.conversations) {
          const pending = remote.conversations.find(c => c.id === entry.id)?.messages.filter(m => m.id.startsWith("pending-")) ?? [];
          const present = new Set(entry.messages.flatMap(m => m.parts.flatMap(p =>
            p.type === "tool-solve_schedule" && "output" in p && p.output && typeof p.output === "object" && "taskId" in p.output
              ? ["pending-"+p.output.taskId] : [])));
          for (const message of pending) if (!present.has(message.id) && !entry.messages.some(m => m.id === message.id)) entry.messages.push(message);
        }
        // A document starts a fresh chat; saved conversations remain selectable.
        // Stores survive route changes and floating-panel toggles within this page.
        history.activeId = crypto.randomUUID();
        this.publish({ ready: true, history, scope, preferences:cloud?.preferences, error:false });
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
    this.persist(next);
    if (!this.snapshot.scope) return;
    const entry = next.conversations.find(c => c.id === id);
    if (!entry) return;
    clearTimeout(this.timers.get(id));
    this.timers.set(id, setTimeout(() => {
      this.timers.delete(id);
      const text = entry.messages.map(({id,role,parts}) => ({
        id,role,parts:parts.flatMap(p => p.type === "text" ? [{type:"text",text:p.text}] : []),
      })).filter(m => m.parts.length);
      if (!text.length) return;
      void this.cloudPost({ action:"save",conversation:{id,title:entry.title,updatedAt:entry.updatedAt,messages:text} })
        .catch(() => this.publish({ ...this.snapshot, cloudError:true }));
    }, 650));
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
