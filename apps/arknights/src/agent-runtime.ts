import type { Chat } from "@ai-sdk/react";
import type { ChatRequestOptions, UIMessage } from "ai";
import type { AgentResumeDecision } from "@riic/contracts/agent";
import { AGENT_BROADCAST_CHANNEL, agentArtifactFromOutput } from "./agent-artifact-bridge.ts";
import { AGENT_UNAVAILABLE_ERROR } from "./agent-chat-errors.ts";
import { isTaskSuspendedPart } from "./agent-response-layout.ts";
import { confirmationFinalStatus, interruptedTaskId, reconcileAgentRun, recoverableRuns } from "./agent-run-recovery.ts";

export interface AgentConfirmSubmit {
  runId: string;
  toolCallId: string;
  decision: AgentResumeDecision;
  patch?: Record<string, unknown>;
  idempotencyKey: string;
}

export interface AgentRuntimeConversation {
  owner: string;
  chat: Chat<UIMessage>;
  requestOptions?: ChatRequestOptions;
  running: boolean;
  save: (id: string, messages: UIMessage[]) => void;
  savedMessages: UIMessage[];
  lifetime: AbortController;
  resume?: { runId: string; controller: AbortController };
  checking?: { runId: string; controller: AbortController };
  confirmationErrors: Map<string, string>;
  unverifiedRuns: Set<string>;
}

const pollDelays = [0, 300, 750, 1500, 3000];

function waitForPoll(delay: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    if (!delay || signal.aborted) { resolve(); return; }
    function finish() { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); }
    const timer = setTimeout(finish, delay);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function scheduleArtifacts(messages: UIMessage[]) {
  return messages.flatMap(message => message.parts.flatMap(part => {
    if (part.type !== "tool-solve_schedule" || !("output" in part) || !("toolCallId" in part) || !("state" in part) || part.state !== "output-available") return [];
    const output = part.output as { artifactId?: unknown } | undefined;
    const handoff = agentArtifactFromOutput(output);
    return handoff ? [{ key: typeof output?.artifactId === "string" ? output.artifactId : `${message.id}:${part.toolCallId}`, handoff }] : [];
  }));
}

/** Owns live requests independently of route/component lifetimes. */
export class AgentRuntime {
  private conversations = new Map<string, AgentRuntimeConversation>();
  private listeners = new Set<() => void>();
  private announcedArtifacts = new Map<string, Set<string>>();
  private revision = 0;
  private readonly loadTransport: () => Promise<typeof import("./agent-chat-transport.ts")>;
  private readonly delays: readonly number[];
  constructor(loadTransport = () => import("./agent-chat-transport.ts"), delays: readonly number[] = pollDelays) {
    this.loadTransport = loadTransport;
    this.delays = delays;
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getSnapshot = () => this.revision;
  getServerSnapshot = () => 0;
  private publish() { this.revision++; this.listeners.forEach((listener) => listener()); }

  getConversation(owner: string, id: string, messages: UIMessage[], save: AgentRuntimeConversation["save"], createChat: () => Chat<UIMessage>) {
    const key = `${owner}:${id}`;
    let entry = this.conversations.get(key);
    if (!entry) {
      // The route supplies the SDK instance so other pages do not load the chat SDK.
      entry = { owner, chat: createChat(), running: false, save, savedMessages: messages, lifetime: new AbortController(), confirmationErrors: new Map(), unverifiedRuns: new Set() };
      const announced = this.announcedArtifacts.get(owner) ?? new Set<string>();
      for (const { key } of scheduleArtifacts(messages)) announced.add(key);
      this.announcedArtifacts.set(owner, announced);
      this.conversations.set(key, entry);
    }
    // Keep the active entry most recent; retain all in-flight work during eviction.
    this.conversations.delete(key);
    this.conversations.set(key, entry);
    for (const [oldKey, old] of this.conversations) {
      if (this.conversations.size <= 5) break;
      if (old !== entry && !old.running) this.conversations.delete(oldKey);
    }
    return entry;
  }

  runningConversationIds(owner: string | null) {
    return [...this.conversations.values()].filter((entry) => entry.owner === owner && entry.running).map((entry) => entry.chat.id);
  }

  setRequestOptions(entry: AgentRuntimeConversation, options: ChatRequestOptions | undefined) {
    entry.requestOptions = options;
  }

  private checkpoint(entry: AgentRuntimeConversation) {
    if (entry.lifetime.signal.aborted || entry.savedMessages === entry.chat.messages) return;
    entry.save(entry.chat.id, entry.chat.messages);
    entry.savedMessages = entry.chat.messages;
    if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return;
    const announced = this.announcedArtifacts.get(entry.owner);
    if (!announced) return;
    const ready = scheduleArtifacts(entry.chat.messages).filter(({ key }) => !announced.has(key));
    if (!ready.length) return;
    let channel: BroadcastChannel | undefined;
    try {
      channel = new BroadcastChannel(AGENT_BROADCAST_CHANNEL);
      for (const { key, handoff } of ready) {
        if (announced.has(key)) continue;
        channel.postMessage({ type: "plan-ready", ...handoff });
        announced.add(key);
      }
    } catch {
      // Broadcast is optional. The saved result remains available in the conversation.
    } finally { channel?.close(); }
  }

  async run(entry: AgentRuntimeConversation, action: () => Promise<void>) {
    if (entry.running || entry.lifetime.signal.aborted) return;
    entry.running = true;
    this.publish();
    const timer = setInterval(() => this.checkpoint(entry), 750);
    try {
      const pending = action();
      this.checkpoint(entry);
      await pending;
    } finally {
      clearInterval(timer);
      this.checkpoint(entry);
      entry.running = false;
      this.publish();
    }
  }

  private updateMessage(entry: AgentRuntimeConversation, id: string, update: (message: UIMessage) => UIMessage) {
    if (!entry.lifetime.signal.aborted) {
      entry.chat.messages = entry.chat.messages.map(message => message.id === id ? update(message) : message);
      this.checkpoint(entry);
    }
  }

  private async reconcile(entry: AgentRuntimeConversation, id: string, runId: string, failedActionId?: string) {
    if (entry.lifetime.signal.aborted) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([entry.lifetime.signal, controller.signal]);
    entry.unverifiedRuns.add(runId);
    entry.checking = { runId, controller };
    this.publish();
    try {
      const transport = await this.loadTransport();
      for (const delay of this.delays) {
        await waitForPoll(delay, signal);
        if (signal.aborted) return;
        let snapshot;
        try {
          snapshot = await transport.readAgentRunStatus(runId, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
        } catch (error) {
          if (signal.aborted) return;
          if (!(error instanceof transport.AgentChatHttpError)) throw new Error(AGENT_UNAVAILABLE_ERROR, { cause: error });
          if (error.status !== 404) throw error;
          snapshot = null;
        }
        if (signal.aborted) return;
        if (snapshot?.status === "running") continue;
        this.updateMessage(entry, id, message => reconcileAgentRun(message, runId, snapshot));
        entry.unverifiedRuns.delete(runId);
        if (snapshot?.status !== "suspended" || snapshot.decisions.some(item => item.actionId === failedActionId)) entry.confirmationErrors.delete(runId);
        return;
      }
      entry.confirmationErrors.set(runId, AGENT_UNAVAILABLE_ERROR);
    } catch (error) {
      if (!signal.aborted) entry.confirmationErrors.set(runId, error instanceof Error ? error.message : AGENT_UNAVAILABLE_ERROR);
    } finally {
      entry.checking = undefined;
      if (!entry.lifetime.signal.aborted) this.publish();
    }
  }

  async recover(entry: AgentRuntimeConversation, targetRunId?: string) {
    const candidates = [...recoverableRuns(entry.chat.messages)].filter(([runId]) => !targetRunId || runId === targetRunId);
    if (!candidates.length) return;
    await this.run(entry, async () => {
      for (const [runId, id] of candidates) {
        entry.confirmationErrors.delete(runId);
        await this.reconcile(entry, id, runId);
        if (entry.unverifiedRuns.has(runId)) break;
      }
    });
  }

  async send(entry: AgentRuntimeConversation, action: () => Promise<void>) {
    await this.run(entry, async () => {
      try { await action(); }
      finally {
        const last = entry.chat.messages.at(-1);
        if (last && !last.parts.some(isTaskSuspendedPart)) {
          const id = interruptedTaskId(last);
          if (id) await this.reconcile(entry, last.id, id);
        }
      }
    });
  }

  async resume(entry: AgentRuntimeConversation, { runId, toolCallId, ...request }: AgentConfirmSubmit) {
    if (entry.running || entry.lifetime.signal.aborted || entry.unverifiedRuns.has(runId)) return;
    const original = entry.chat.messages.find(message => message.parts.some(part => isTaskSuspendedPart(part) &&
      part.data.taskRunId === runId && part.data.toolCallId === toolCallId && !part.data.resolvedDecision &&
      !confirmationFinalStatus(part.data) && Date.parse(part.data.expiresAt) > Date.now()));
    if (!original) return;
    await this.run(entry, async () => {
      const controller = new AbortController();
      const signal = AbortSignal.any([entry.lifetime.signal, controller.signal]);
      entry.resume = { runId, controller };
      entry.confirmationErrors.delete(runId);
      this.publish();
      let failedActionId: string | undefined;
      try {
        const { resumeAgentTaskStream } = await this.loadTransport();
        signal.throwIfAborted();
        // A response header does not indicate that the decision was committed.
        for await (const snapshot of resumeAgentTaskStream({ runId, request: { toolCallId, ...request }, signal, message: original })) {
          if (signal.aborted) break;
          this.updateMessage(entry, original.id, () => ({ ...snapshot, id: original.id }));
        }
      } catch (error) {
        if (!signal.aborted) {
          failedActionId = toolCallId;
          entry.confirmationErrors.set(runId, error instanceof Error && !(error instanceof TypeError) ? error.message : AGENT_UNAVAILABLE_ERROR);
        }
      } finally {
        entry.resume = undefined;
        if (!entry.lifetime.signal.aborted) await this.reconcile(entry, original.id, runId, failedActionId);
      }
    });
  }

  stop(entry: AgentRuntimeConversation) {
    if (entry.resume) entry.resume.controller.abort();
    else if (entry.checking) entry.checking.controller.abort();
    else void entry.chat.stop();
  }

  flush = () => { this.conversations.forEach((entry) => this.checkpoint(entry)); };

  // Navigation keeps requests alive; changing accounts must not do so.
  activateOwner(owner: string | null) {
    for (const [key, entry] of this.conversations) {
      if (entry.owner === owner) continue;
      this.checkpoint(entry);
      entry.lifetime.abort();
      void entry.chat.stop();
      this.conversations.delete(key);
    }
    for (const key of this.announcedArtifacts.keys()) if (key !== owner) this.announcedArtifacts.delete(key);
    this.publish();
  }

  dispose = () => {
    this.activateOwner(null);
  };
}
