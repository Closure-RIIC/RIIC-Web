import { cloudMessages, taskReference } from "@riic/agent-core/memory/cloud-messages";
import type { UIMessage } from "ai";
import type { AgentModelId } from "./agent-models.ts";
import { createInlineThinkingFilter } from "./agent-answer.ts";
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

export interface AgentHistory {
  version: 1;
  conversations: AgentConversation[];
  activeId: string;
  expanded: boolean;
}

export function emptyAgentHistory(): AgentHistory {
  return { version: 1, conversations: [], activeId: "", expanded: true };
}

/** Finish partial stream states before a saved conversation is sent back to the SDK. */
export function restoreAgentMessages(messages: UIMessage[]): UIMessage[] {
  return structuredClone(messages).map((message) => {
    let stripThinking = createInlineThinkingFilter();
    return {
      ...message,
      parts: message.parts.flatMap<UIMessage["parts"][number]>((part) => {
        if (part.type === "step-start" || part.type.startsWith("tool-") || part.type === "dynamic-tool") {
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
  const title = firstUser.parts.filter((part) => part.type === "text").map((part) => part.text).join(" ").replace(/\s+/g, " ").trim()
    || firstUser.parts.find((part) => part.type === "file")?.filename || "…";
  const previous = history.conversations.find((entry) => entry.id === id);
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
    const latestMessages = entry.updatedAt >= previous.updatedAt ? entry : previous;
    const latestPreferences = (entry.preferencesUpdatedAt ?? 0) >= (previous.preferencesUpdatedAt ?? 0) ? entry : previous;
    conversations.set(entry.id, { ...latestMessages, selectedModel: latestPreferences.selectedModel,
      imageMode: latestPreferences.imageMode, preferencesUpdatedAt: latestPreferences.preferencesUpdatedAt });
  }
  return { ...incoming, conversations: [...conversations.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, AGENT_HISTORY_LIMIT) };
}

// Merge a server text snapshot without replacing richer local files or cards.
// Divergent edits become a separate local conversation instead of silently
// overwriting another device's revision. Only a future user turn syncs a fork.
export function restoreCloudHistory(local: AgentHistory, cloud: AgentHistory, forkId: () => string) {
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
    const prefix = remote.messages.length >= 200 && start > 0 ? saved.messages.slice(0, start) : [];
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
    })] : [...saved.messages];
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
          const original = messages[index];
          const text = (m: UIMessage) => m.parts.flatMap(p => p.type === "text" ? [p.text] : []).join("");
          const localText = text(original);
          const fullText = text(reply);
          if (fullText.length > localText.length && fullText.startsWith(localText)) {
            messages[index] = { ...original, parts: reply.parts };
          }
        }
      }
    }
    const seen = new Set(messages.flatMap(m => m.parts.map(taskReference).filter(Boolean)));
    for (const message of remote.messages) {
      const missing = message.parts.filter(p => {
        const id = taskReference(p);
        return id && !seen.has(id);
      });
      if (missing.length) messages.push({ ...message, id: "pending-" + taskReference(missing[0]), parts: missing });
    }
    entries.set(remote.id, { ...saved, ...(newer ? { updatedAt: remote.updatedAt, title: remote.title } : {}),
      cloudVersion: remote.cloudVersion, messages });
  }
  return { ...local, conversations: [...entries.values()].sort((a,b) => b.updatedAt - a.updatedAt).slice(0, AGENT_HISTORY_LIMIT) };
}
