import { answerStatusFields, cloudMessages, taskReference } from "@riic/agent-core/memory/cloud-messages";
import type { UIMessage } from "ai";
import type { AgentModelId } from "./agent-models.ts";
import { createInlineThinkingFilter, isThinkingBoundaryPart } from "./agent-answer.ts";
import { hasIncompleteAgentAnswer } from "./agent-response-layout.ts";

export const AGENT_HISTORY_LIMIT = 5;

export interface AgentConversationPreferences {
  selectedModel?: AgentModelId;
  imageMode?: "include" | "exclude";
}

export interface AgentConversation extends AgentConversationPreferences {
  cloudVersion?: number;
  id: string;
  title: string;
  updatedAt: number;
  messages: UIMessage[];
  preferencesUpdatedAt?: number;
}

export type AgentThreadSummary = Pick<AgentConversation, "id" | "title" | "updatedAt">;

export function parseAgentThreadPage(value: unknown): { threads: AgentThreadSummary[]; nextCursor: string | null } {
  const page = value as { threads?: unknown; nextCursor?: unknown } | undefined;
  if (!Array.isArray(page?.threads) || (page.nextCursor !== null && (typeof page.nextCursor !== "string" || !page.nextCursor))) {
    throw new Error("invalid thread page");
  }
  const threads = page.threads.map((entry: AgentThreadSummary) => {
    if (!entry || typeof entry.id !== "string" || !entry.id || typeof entry.title !== "string" || !Number.isFinite(entry.updatedAt)) {
      throw new Error("invalid thread summary");
    }
    return { id: entry.id, title: entry.title, updatedAt: entry.updatedAt };
  });
  return { threads, nextCursor: page.nextCursor };
}

export function parseAgentThreadDetail(value: unknown): AgentConversation | undefined {
  if (!value || typeof value !== "object") return undefined;
  const entry = value as Partial<AgentConversation> & { modelId?: unknown };
  if (!Number.isSafeInteger(entry.cloudVersion) || (entry.cloudVersion ?? 0) < 1) return undefined;
  const history = parseAgentHistory({ version: 1, conversations: [{
    id: entry.id, title: entry.title, updatedAt: entry.updatedAt, cloudVersion: entry.cloudVersion,
    messages: entry.messages, selectedModel: entry.modelId,
  }] });
  return history.conversations[0];
}

export interface AgentHistory {
  version: 1;
  conversations: AgentConversation[];
  activeId: string;
  expanded: boolean;
}

export function emptyAgentHistory(): AgentHistory {
  return { version: 1, conversations: [], activeId: "", expanded: true };
}

async function sha256(value: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

export { agentHistoryScopeKey } from "./agent-history-identity.ts";

export function agentHistoryScopeId(scopeKey: string) {
  return sha256(scopeKey);
}

export async function projectLegacyAgentConversation(entry: AgentConversation) {
  const messages = cloudMessages(restoreAgentMessages(entry.messages)).flatMap(message => {
    const parts = message.parts.filter(part => !taskReference(part));
    return parts.length ? [{ ...message, parts }] : [];
  });
  if (!messages.length) return;
  return {
    id: "legacy-" + await sha256(entry.id),
    title: entry.title,
    updatedAt: entry.updatedAt,
    messages,
    selectedModel: entry.selectedModel,
  };
}

/** Finish partial stream states before a saved conversation is sent back to the SDK. */
export function restoreAgentMessages(messages: UIMessage[]): UIMessage[] {
  return structuredClone(messages).map((message) => {
    let stripThinking = createInlineThinkingFilter();
    return {
      ...message,
      parts: message.parts.flatMap<UIMessage["parts"][number]>((part) => {
        if (isThinkingBoundaryPart(part)) {
          stripThinking = createInlineThinkingFilter();
        }
        if (message.role === "assistant" && part.type === "text") {
          const text = stripThinking(part.text);
          return text.trim() ? [{ ...part, text, state: "done" }] : [];
        }
        if (part.type === "text" || part.type === "reasoning") return [{ ...part, state: "done" as const }];
        if (part.type.startsWith("tool-") || part.type === "dynamic-tool") {
          const tool = part as typeof part & { state: string };
          if (tool.state === "input-streaming") return [];
          if (tool.state === "input-available") return [{ ...tool, state: "output-error", errorText: "上次回复已中断，请重新提问。" } as typeof part];
        }
        return [part];
      }),
    };
  }).filter((message) => message.parts.length > 0 || hasIncompleteAgentAnswer(message));
}

export function updateAgentConversation(history: AgentHistory, id: string, messages: UIMessage[], now = Date.now(), preferences?: AgentConversationPreferences, preferencesUpdatedAt = now): AgentHistory {
  const firstUser = messages.find((message) => message.role === "user");
  if (!firstUser) return history;
  const previous = history.conversations.find((entry) => entry.id === id);
  const title = previous?.title || firstUser.parts.filter((part) => part.type === "text").map((part) => part.text).join(" ").replace(/\s+/g, " ").trim()
    || firstUser.parts.find((part) => part.type === "file")?.filename || "…";
  const appliedPreferences = preferencesUpdatedAt >= (previous?.preferencesUpdatedAt ?? 0) ? preferences : undefined;
  const preferencesChanged = appliedPreferences && (appliedPreferences.selectedModel !== previous?.selectedModel || appliedPreferences.imageMode !== previous?.imageMode);
  const conversation: AgentConversation = { cloudVersion: previous?.cloudVersion, selectedModel: previous?.selectedModel, imageMode: previous?.imageMode, ...appliedPreferences,
    preferencesUpdatedAt: preferencesChanged ? preferencesUpdatedAt : previous?.preferencesUpdatedAt,
    id, title: [...title].slice(0, 40).join(""), updatedAt: now, messages: structuredClone(messages) };
  return {
    ...history,
    conversations: [conversation, ...history.conversations.filter((entry) => entry.id !== id)]
      .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, AGENT_HISTORY_LIMIT),
  };
}

/** A preference change must preserve the last message checkpoint. */
export function updateAgentConversationPreferences(history: AgentHistory, id: string, preferences: AgentConversationPreferences, now = Date.now()): AgentHistory {
  if (!history.conversations.some((entry) => entry.id === id)) return history;
  return { ...history, conversations: history.conversations.map((entry) => entry.id === id ? { ...entry, ...preferences, preferencesUpdatedAt: now } : entry) };
}

export function parseAgentHistory(value: unknown): AgentHistory {
  if (!value || typeof value !== "object") return emptyAgentHistory();
  const raw = value as Partial<AgentHistory>;
  if (raw.version !== 1 || !Array.isArray(raw.conversations)) return emptyAgentHistory();
  const ids = new Set<string>();
  const conversations = raw.conversations.filter((entry) => {
    if (!entry || typeof entry.id !== "string" || !entry.id || ids.has(entry.id)
      || typeof entry.title !== "string" || !Number.isFinite(entry.updatedAt) || !Array.isArray(entry.messages)) return false;
    if (!entry.messages.length || !entry.messages.every((message) => message && typeof message.id === "string"
      && ["user", "assistant"].includes(message.role) && Array.isArray(message.parts)
      && message.parts.every((part) => part && typeof part.type === "string"
        && (!(part.type === "text" || part.type === "reasoning") || typeof part.text === "string")
        && (part.type !== "file" || (typeof part.url === "string" && typeof part.mediaType === "string"))))) return false;
    ids.add(entry.id);
    return true;
  }).map((entry) => ({ ...entry,
    selectedModel: entry.selectedModel === "deepseek" || entry.selectedModel === "glm" || entry.selectedModel === "gpt" ? entry.selectedModel : undefined,
    imageMode: entry.imageMode === "exclude" ? "exclude" as const : "include" as const,
    preferencesUpdatedAt: Number.isFinite(entry.preferencesUpdatedAt) ? entry.preferencesUpdatedAt : undefined,
  })).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, AGENT_HISTORY_LIMIT);
  return { version: 1, conversations, activeId: typeof raw.activeId === "string" ? raw.activeId : "", expanded: raw.expanded !== false };
}

export function mergeAgentHistories(stored: AgentHistory, incoming: AgentHistory): AgentHistory {
  const conversations = new Map(stored.conversations.map((entry) => [entry.id, entry]));
  for (const entry of incoming.conversations) {
    const previous = conversations.get(entry.id);
    if (!previous) { conversations.set(entry.id, entry); continue; }
    const versionOrder = (entry.cloudVersion ?? 0) - (previous.cloudVersion ?? 0);
    const latestMessages = versionOrder > 0 || (versionOrder === 0 && entry.updatedAt >= previous.updatedAt) ? entry : previous;
    const latestPreferences = (entry.preferencesUpdatedAt ?? 0) >= (previous.preferencesUpdatedAt ?? 0) ? entry : previous;
    conversations.set(entry.id, { ...latestMessages, selectedModel: latestPreferences.selectedModel,
      imageMode: latestPreferences.imageMode, preferencesUpdatedAt: latestPreferences.preferencesUpdatedAt });
  }
  return { ...incoming, conversations: [...conversations.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, AGENT_HISTORY_LIMIT) };
}

function fillMissingCloudMessages(local: UIMessage[], remote: UIMessage[]): UIMessage[] {
  const localIds = new Set(local.map(message => message.id));
  const before = new Map<string, UIMessage[]>();
  let missing: UIMessage[] = [];
  let lastMatch: string | undefined;
  for (const message of remote) {
    if (localIds.has(message.id)) {
      before.set(message.id, missing);
      missing = [];
      lastMatch = message.id;
    } else if (message.parts.some(part => !taskReference(part))) {
      missing.push(message);
    }
  }
  if (!lastMatch) return local;
  return local.flatMap(message => [...(before.get(message.id) ?? []), message, ...(message.id === lastMatch ? missing : [])]);
}

function taskOutput(part: UIMessage["parts"][number]): Record<string, unknown> | undefined {
  const output = "output" in part ? part.output : undefined;
  return output && typeof output === "object" ? output as Record<string, unknown> : undefined;
}

function restoreTaskPart(local: UIMessage["parts"][number], remote: UIMessage["parts"][number]) {
  const cached = taskOutput(local);
  const authoritative = taskOutput(remote);
  if (cached?.workbenchSession && cached.plan && authoritative?.taskState === "completed"
    && (!authoritative.artifactId || cached.artifactId === authoritative.artifactId)) return local;
  return remote;
}

// Merge a server text snapshot without replacing richer local files or cards.
// Divergent edits become a separate local conversation instead of silently
// overwriting another device's revision. Only a future user turn syncs a fork.
export function restoreCloudHistory(local: AgentHistory, cloud: AgentHistory, forkId: () => string, completeThread = false) {
  const entries = new Map(local.conversations.map(entry => [entry.id, entry]));
  for (const remote of cloud.conversations) {
    const saved = entries.get(remote.id);
    if (!saved) { entries.set(remote.id, remote); continue; }
    const newer = (remote.cloudVersion ?? 0) > (saved.cloudVersion ?? 0);
    if ((remote.cloudVersion ?? 0) < (saved.cloudVersion ?? 0)) continue;
    const indexed = new Map(saved.messages.map(m => [m.id, m]));
    const remoteIds = new Set(remote.messages.map(m => m.id));
    // The server returns a window. Messages before it are not divergent edits.
    const start = saved.messages.findIndex(m => m.id === remote.messages[0]?.id);
    const prefix = !completeThread && remote.messages.length >= 200 && start > 0 ? saved.messages.slice(0, start) : [];
    const extra = cloudMessages(saved.messages.slice(prefix.length)).filter(m => !remoteIds.has(m.id));
    const collision = newer && (extra.some(m => m.role === "user") || remote.messages.some(message => {
      const localMessage = indexed.get(message.id);
      if (!localMessage || localMessage.role !== "user") return false;
      const text = (m: UIMessage) => m.parts.flatMap(p => p.type === "text" ? [p.text] : []).join("");
      return text(message) !== text(localMessage) &&
        !(text(message) === "📎" && localMessage.parts.some(p => p.type === "file") && !text(localMessage));
    }));
    if (collision) {
      const id = forkId();
      entries.set(id, { ...saved, id, title: saved.title + " (2)", cloudVersion: undefined });
    }
    const messages = newer ? [...prefix, ...remote.messages.map(m => {
      const original = indexed.get(m.id);
      if (!original || original.role !== m.role || collision) return m;
      const [plain] = cloudMessages([original]);
      if (!plain && original.role === "user" && original.parts.some(p => p.type === "file")) return original;
      return JSON.stringify(plain) === JSON.stringify(cloudMessages([m])[0]) ? original : m;
    })] : completeThread ? fillMissingCloudMessages(saved.messages, remote.messages) : [...saved.messages];
    // Headers acknowledge a question before the stream finishes. The server
    // may have a complete answer to the same version after the tab closed.
    if (!newer && remote.cloudVersion) {
      const question = [...remote.messages].reverse().find(m => m.role === "user");
      if (question && question.id === [...messages].reverse().find(m => m.role === "user")?.id) {
        for (const reply of remote.messages.slice(remote.messages.indexOf(question) + 1)) {
          const index = messages.findIndex(m => m.id === reply.id);
          if (index < 0) {
            if (!reply.parts.some(taskReference)) messages.push(reply);
            continue;
          }
          let original = messages[index];
          const text = (m: UIMessage) => m.parts.flatMap(p => p.type === "text" ? [p.text] : []).join("");
          const localText = text(original);
          const fullText = text(reply);
          // The tab may have closed between the last delta and the status.
          // Keep local card data but honor the server's completion state.
          if (fullText.startsWith(localText) && (hasIncompleteAgentAnswer(original) || hasIncompleteAgentAnswer(reply))) {
            const status = answerStatusFields(reply).metadata;
            original = { ...original, metadata: { ...original.metadata as object,
              answerStatus: status?.answerStatus ?? "complete", canContinue: status?.canContinue === true } };
          }
          if (fullText.length > localText.length && fullText.startsWith(localText)) {
            messages[index] = { ...original, parts: reply.parts.map(part =>
              "toolCallId" in part ? original.parts.find(candidate => "toolCallId" in candidate &&
                candidate.toolCallId === part.toolCallId && candidate.type === part.type) ?? part : part) };
          } else {
            const calls = new Set(original.parts.flatMap(part => "toolCallId" in part ? [part.toolCallId] : []));
            messages[index] = { ...original, parts: [...original.parts, ...reply.parts.filter(part =>
              "toolCallId" in part && !calls.has(part.toolCallId))] };
          }
        }
      }
    }
    const authoritativeTasks = new Map<string, UIMessage["parts"][number]>();
    const savedTaskParts = new Map<string, UIMessage["parts"][number]>();
    for (const [source, target] of [[remote.messages, authoritativeTasks], [saved.messages, savedTaskParts]] as const) {
      for (const message of source) {
        for (const part of message.parts) {
          const id = taskReference(part);
          if (id) target.set(id, part);
        }
      }
    }
    const seen = new Set<string>();
    for (const [index, message] of messages.entries()) {
      messages[index] = { ...message, parts: message.parts.map(part => {
        const id = taskReference(part);
        if (!id) return part;
        seen.add(id);
        const latest = authoritativeTasks.get(id);
        return latest ? restoreTaskPart(savedTaskParts.get(id) ?? part, latest) : part;
      }) };
    }
    for (const message of remote.messages) {
      const missing = message.parts.filter(p => {
        const id = taskReference(p);
        return id && !seen.has(id);
      });
      if (missing.length) {
        for (const part of missing) {
          const id = taskReference(part);
          if (id) seen.add(id);
        }
        messages.push({ ...message, id: "pending-" + taskReference(missing[0]), parts: missing });
      }
    }
    entries.set(remote.id, { ...saved, ...(newer ? { updatedAt: remote.updatedAt, title: remote.title } : {}),
      cloudVersion: remote.cloudVersion, messages });
  }
  return { ...local, conversations: [...entries.values()].sort((a,b) => b.updatedAt - a.updatedAt).slice(0, AGENT_HISTORY_LIMIT) };
}
