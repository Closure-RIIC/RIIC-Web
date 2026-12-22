"use client";

import { useEffect, useSyncExternalStore } from "react";
import type { UIMessage } from "ai";
import type { Preference } from "@riic/agent-core/memory/preferences";
import {
  AGENT_HISTORY_LIMIT, agentHistoryScopeId, emptyAgentHistory, mergeAgentHistories, parseAgentHistory, parseAgentThreadDetail,
  parseAgentThreadPage, projectLegacyAgentConversation, restoreCloudHistory, updateAgentConversation, updateAgentConversationPreferences,
  type AgentConversation, type AgentConversationPreferences, type AgentHistory, type AgentThreadSummary,
} from "@/agent-history";
import { useWebsiteSession } from "@/website-session";
import { readIdentity, serverIdentity, stores, subscribeIdentity } from "@/agent-history-identity";

// IndexedDB retains attachments and tool results without localStorage's small string quota.
const DATABASE = "riic-agent-history-v1";
const OBJECT_STORE = "accounts";
type ImportStatus = "pending" | "done" | "conflict" | "empty" | "error";
type LegacyImport = { status: ImportStatus; threadId?: string };
type Snapshot = {
  ready: boolean;
  history: AgentHistory;
  legacy?: AgentHistory;
  activeLegacyId?: string;
  legacyImports?: Record<string, LegacyImport>;
  olderThreads?: AgentThreadSummary[];
  olderCursor?: string | null;
  loadingOlder?: boolean;
  olderError?: boolean;
  loadingThreadId?: string;
  threadError?: string;
  openedCloudThread?: Pick<AgentConversation, "id" | "messages">;
  pendingMemory?: string[];
  scope?: string;
  expectedScope?: string;
  scopeChanged?: boolean;
  preferences?: Preference[];
  cloudError?: boolean;
  memoryConflict?: boolean;
  error: boolean;
};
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

export class AgentHistoryStore {
  private snapshot = initialSnapshot;
  private selection = 0;
  private localKey?: string;
  private serverTurns = false;
  private readonly lifetime = new AbortController();
  isCurrent = () => !this.lifetime.signal.aborted;
  dispose = () => this.lifetime.abort();
  private signal(ms: number) {
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(ms)]);
  }
  cloudVersion = (id: string) => this.serverTurns ? this.versions.get(id) ?? 0 : undefined;
  // The HTTP request and first IndexedDB write run concurrently. A fast local
  // reply must not invite a reload before its conversation can be reopened.
  localCheckpoint = () => this.writes;
  admitted = (id: string, version: number) => {
    if (!this.isCurrent() || !this.serverTurns || !Number.isSafeInteger(version) || version <= (this.versions.get(id) ?? 0)) return;
    this.versions.set(id, version);
    const history = this.snapshot.history;
    this.persist({ ...history, conversations: history.conversations.map(c =>
      c.id === id ? { ...c, cloudVersion: version } : c) });
  };
  private readonly versions = new Map<string, number>();
  private async cloudPost(body: object) {
    const response = await fetch("/api/agent/cloud", {
      method: "POST", signal: this.signal(8000), headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, scope: this.snapshot.scope }),
    });
    if (!response.ok && response.status !== 409) throw new Error("cloud");
    return (await response.json()).data;
  }
  editPreference = async (key: string, value: string | null) => {
    if (!this.isCurrent() || !this.snapshot.scope || this.snapshot.pendingMemory?.length) return;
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
        memoryConflict: false,
      });
    };
    // Reflect a pause immediately. Other edits cannot race the mode change.
    update({ key, value, revision }, true);
    try {
      const result = await this.cloudPost({ action: "memory", key, value, revision, modeRevision });
      if (!result.saved) {
        await this.refreshPreferences();
        this.publish({ ...this.snapshot, pendingMemory: [], memoryConflict: true });
        return;
      }
      if (result.revision !== revision + 1) throw new Error("unexpected revision");
      update({ ...previous, key, value, revision: result.revision, source: "explicit", confidence: 1 }, false);
      await this.refreshPreferences().catch(() => this.publish({ ...this.snapshot, cloudError: true }));
    } catch { update(previous, false, true); }
  };
  refreshPreferences = async () => {
    if (!this.isCurrent() || !this.snapshot.scope) return;
    const response = await fetch("/api/agent/cloud", { cache: "no-store", signal: this.signal(5000) });
    if (!response.ok) throw new Error("cloud");
    const { data } = await response.json();
    if (data.scope !== this.snapshot.scope || !data.enabled) throw new Error("scope changed");
    this.publish({ ...this.snapshot, preferences: data.preferences });
  };
  private listeners = new Set<() => void>();
  private loading: Promise<void> | undefined;
  private writes = Promise.resolve();
  private preferences = new Map<string, { value: AgentConversationPreferences; updatedAt: number }>();
  constructor(private owner: string | null, private scopeKey: string | undefined) {}
  getSnapshot = () => this.snapshot;
  getServerSnapshot = () => initialSnapshot;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private publish(snapshot: Snapshot) {
    if (!this.isCurrent()) return;
    this.snapshot = snapshot;
    this.listeners.forEach((listener) => listener());
  }
  load = () => {
    this.loading ??= (async () => {
      try {
        const expectedScope = this.scopeKey ? await agentHistoryScopeId(this.scopeKey) : undefined;
        if (!this.isCurrent() || (this.owner && !expectedScope)) return;
        const cloud = expectedScope ? await fetch("/api/agent/cloud", { cache:"no-store", signal: this.signal(5000) })
          .then(async response => response.ok ? (await response.json()).data : null).catch(() => null) : null;
        if (!this.isCurrent()) return;
        const scopeChanged = !!cloud && (cloud.enabled ? cloud.scope : cloud.localScope) !== expectedScope;
        const scope = cloud?.enabled && !scopeChanged ? expectedScope : undefined;
        this.localKey = this.owner && expectedScope ? JSON.stringify([this.owner,expectedScope]) : undefined;
        this.serverTurns = !!scope && cloud?.serverTurns === true;
        let readError = false;
        const read = (key: string) => readHistory(key).catch(() => {
          readError = true;
          return emptyAgentHistory();
        });
        const [local, legacy] = await Promise.all([
          this.localKey && !scopeChanged ? read(this.localKey) : emptyAgentHistory(),
          this.owner ? read(this.owner) : undefined,
        ]);
        const remote = parseAgentHistory({version:1,conversations:cloud?.conversations});
        const history = scope ? restoreCloudHistory(local, remote, () => crypto.randomUUID()) : local;
        for (const entry of history.conversations) this.versions.set(entry.id, entry.cloudVersion ?? 0);
        // A document starts a fresh chat; saved conversations remain selectable.
        // Stores survive route changes and floating-panel toggles within this page.
        history.activeId = crypto.randomUUID();
        this.publish({ ready: true, history, legacy, scope, expectedScope, scopeChanged,
          preferences: scope ? cloud?.preferences : undefined, cloudError: !!this.owner && (!cloud || scopeChanged), error: readError });
      } catch {
        this.publish({ ready: true, history: { ...emptyAgentHistory(), activeId: crypto.randomUUID() }, error: true });
      }
    })();
    return this.loading;
  };
  private persist(history: AgentHistory, changes?: Partial<Snapshot>) {
    if (!this.isCurrent()) return;
    this.publish({ ...this.snapshot, ...changes, history });
    const owner = this.localKey;
    if (!owner) return;
    // Queue writes so an older stream checkpoint can never overwrite a newer reply.
    this.writes = this.writes.then(() => writeHistory(owner, history)).then((saved) => {
      if (this.snapshot.history === history) this.publish({ ...this.snapshot, history: saved, error: false });
      else if (this.snapshot.error) this.publish({ ...this.snapshot, error: false });
    }).catch(() => this.publish({ ...this.snapshot, error: true }));
  }
  save = (id: string, messages: UIMessage[]) => {
    if (!this.snapshot.ready || !this.owner || this.snapshot.scopeChanged) return;
    const preference = this.preferences.get(id);
    const next = updateAgentConversation(this.snapshot.history, id, messages, Date.now(), preference?.value, preference?.updatedAt);
    if (next === this.snapshot.history) return;
    if (this.serverTurns) {
      const current = next.conversations.find(c => c.id === id);
      if (current) current.cloudVersion = this.cloudVersion(id);
    }
    this.persist(next);
  };
  setPreferences = (id: string, preferences: AgentConversationPreferences) => {
    const updatedAt = Date.now();
    this.preferences.set(id, { value: preferences, updatedAt });
    const next = updateAgentConversationPreferences(this.snapshot.history, id, preferences, updatedAt);
    if (next !== this.snapshot.history) this.persist(next);
  };
  loadOlderThreads = async () => {
    const { scope, olderCursor, loadingOlder } = this.snapshot;
    if (!this.isCurrent() || !this.serverTurns || !scope || loadingOlder || olderCursor === null) return;
    this.publish({ ...this.snapshot, loadingOlder: true, olderError: false });
    try {
      let cursor: string | null | undefined = olderCursor;
      const cursors = new Set<string>();
      const summaries = new Map(this.snapshot.olderThreads?.map(thread => [thread.id, thread]));
      do {
        const params = new URLSearchParams({ scope, limit: String(AGENT_HISTORY_LIMIT) });
        if (cursor) params.set("cursor", cursor);
        const response = await fetch("/api/agent/threads?" + params, { cache: "no-store", signal: this.signal(5000) });
        if (!response.ok) throw new Error("thread page");
        const page = parseAgentThreadPage((await response.json()).data);
        if (!this.isCurrent()) return;
        if (cursor) cursors.add(cursor);
        if (page.nextCursor && cursors.has(page.nextCursor)) throw new Error("repeated thread cursor");
        cursor = page.nextCursor;
        const seen = new Set([...this.snapshot.history.conversations.map(thread => thread.id), ...summaries.keys()]);
        const hasOlder = page.threads.some(thread => !seen.has(thread.id));
        for (const thread of page.threads) summaries.set(thread.id, thread);
        if (hasOlder || !cursor) {
          this.publish({ ...this.snapshot, olderThreads: [...summaries.values()], olderCursor: cursor, loadingOlder: false });
          return;
        }
      } while (cursor);
    } catch {
      this.publish({ ...this.snapshot, loadingOlder: false, olderError: true });
    }
  };
  private async fetchThread(id: string, scope: string, minVersion = 1) {
    const url = "/api/agent/threads/" + encodeURIComponent(id) + "?" + new URLSearchParams({ scope });
    const response = await fetch(url, { cache: "no-store", signal: this.signal(8000) });
    if (!response.ok) throw new Error("thread detail");
    const entry = parseAgentThreadDetail((await response.json()).data);
    if (entry?.id !== id || (entry.cloudVersion ?? 0) < Math.max(minVersion, this.cloudVersion(id) ?? 0)) {
      throw new Error("invalid thread detail");
    }
    return entry;
  }
  private mergeThread(thread: AgentConversation, selected: boolean) {
    const history = this.snapshot.history;
    const entry = selected ? { ...thread, updatedAt: Math.max(Date.now(), thread.updatedAt) } : thread;
    const cloud = { ...history, conversations: [entry] };
    const merged = restoreCloudHistory(history, cloud, () => crypto.randomUUID(), true);
    const local = merged.conversations.find(conversation => conversation.id === entry.id);
    if (selected && local) {
      // Keep a chat opened from an older page in the bounded local history.
      local.updatedAt = entry.updatedAt;
      merged.activeId = entry.id;
    }
    this.versions.set(thread.id, thread.cloudVersion ?? 0);
    this.persist(merged, selected ? { activeLegacyId: undefined, loadingThreadId: undefined, openedCloudThread: local } : undefined);
  }
  select = async (id: string, running = false, forceCloud = false) => {
    const { history, scope } = this.snapshot;
    const saved = history.conversations.find(entry => entry.id === id);
    if (!saved && !scope) return false;
    const selection = ++this.selection;
    if (saved && (!scope || running || (!forceCloud && saved.messages.length < 200))) {
      this.persist({ ...history, activeId: id },
        { activeLegacyId: undefined, openedCloudThread: undefined, loadingThreadId: undefined, threadError: undefined });
      return true;
    }
    if (!scope) return false;
    this.publish({ ...this.snapshot, loadingThreadId: id, threadError: undefined });
    try {
      const thread = await this.fetchThread(id, scope);
      if (!this.isCurrent() || selection !== this.selection) return false;
      this.mergeThread(thread, true);
      return true;
    } catch {
      if (selection === this.selection) this.publish({ ...this.snapshot, loadingThreadId: undefined, threadError: id });
      return false;
    }
  };
  consumeCloudOpening = (messages: UIMessage[]) => {
    if (!this.isCurrent() || this.snapshot.openedCloudThread?.messages !== messages) return false;
    this.publish({ ...this.snapshot, openedCloudThread: undefined });
    return true;
  };
  selectLegacy = (id: string) => {
    if (!this.snapshot.legacy?.conversations.some(entry => entry.id === id)) return;
    ++this.selection;
    this.publish({ ...this.snapshot, activeLegacyId: id, openedCloudThread: undefined, loadingThreadId: undefined, threadError: undefined,
      history: { ...this.snapshot.history, activeId: crypto.randomUUID() } });
  };
  importLegacy = async (id: string) => {
    const { scope, legacy, legacyImports, expectedScope } = this.snapshot;
    const entry = legacy?.conversations.find(conversation => conversation.id === id);
    if (!this.isCurrent() || !scope || !entry || legacyImports?.[id]?.status === "pending" || legacyImports?.[id]?.status === "done") return;
    const status = (value: ImportStatus, threadId?: string) => this.publish({ ...this.snapshot,
      legacyImports: { ...this.snapshot.legacyImports, [id]: { status: value, threadId } } });
    status("pending");
    try {
      const conversation = await projectLegacyAgentConversation(entry);
      if (!this.isCurrent()) return;
      if (!conversation) {
        status("empty");
        return;
      }
      const response = await fetch("/api/agent/threads/import-local", {
        method: "POST", signal: this.signal(8000), headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope, conversation }),
      });
      if (!this.isCurrent()) return;
      if (response.status === 409) {
        status("conflict");
        return;
      }
      if (!response.ok) throw new Error("import failed");
      const { data } = await response.json();
      if (!this.isCurrent() || expectedScope !== this.snapshot.expectedScope) return;
      if (data?.id !== conversation.id || !Number.isSafeInteger(data.version) || data.version < 1) throw new Error("invalid import result");
      const thread = await this.fetchThread(conversation.id, scope, data.version);
      if (!this.isCurrent()) return;
      this.mergeThread(thread, false);
      status("done", thread.id);
    } catch {
      status("error");
    }
  };
  startNew = () => {
    if (!this.isCurrent()) return;
    if (!this.snapshot.ready) {
      void this.load().then(() => { if (this.snapshot.ready) this.startNew(); });
      return;
    }
    ++this.selection;
    this.persist({ ...this.snapshot.history, activeId: crypto.randomUUID() },
      { activeLegacyId: undefined, openedCloudThread: undefined, loadingThreadId: undefined, threadError: undefined });
  };
  toggleExpanded = () => this.persist({ ...this.snapshot.history, expanded: !this.snapshot.history.expanded });
}

function getStore(owner: string | null) {
  const identity = readIdentity();
  let store = stores.get(owner);
  if (!store) { store = new AgentHistoryStore(owner, identity.owner === owner ? identity.scopeKey : undefined); stores.set(owner, store); }
  return store;
}

export function useAgentHistory() {
  const { data, isPending } = useWebsiteSession();
  const owner = !isPending ? data?.user.id ?? null : null;
  useSyncExternalStore(subscribeIdentity, readIdentity, serverIdentity);
  const store = getStore(owner);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  useEffect(() => { void store.load(); }, [store]);
  return { ...snapshot, owner, store, ready: !isPending && snapshot.ready };
}
