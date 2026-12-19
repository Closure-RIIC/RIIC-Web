"use client";

import { createLocalizer as createUiLocalizer } from "@riic/arknights-domain/i18n/localize";
import type UiMessages from "../../../messages/zh-CN/AK_components_agent_AgentHistoryNavigation.json";
const uiText = createUiLocalizer<typeof UiMessages>("AK_components_agent_AgentHistoryNavigation");


import { useId } from "react";
import { ChevronDown, Loader2, Trash2 } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { useLocale } from "use-intl";
import { useAgentHistory } from "@/hooks/use-agent-history";
import { AGENT_HISTORY_LIMIT } from "@/agent-history";
import { useAgentRunningConversations } from "./AgentRuntimeProvider";
import { SidebarMenuAction, SidebarMenuSub, SidebarMenuSubButton, SidebarMenuSubItem, useSidebar } from "@/components/ui/sidebar";

export function AgentHistoryNavigation({ active }: { active: boolean }) {
  const en = useLocale();
  const { ready, owner, history, legacy, activeLegacyId, store, scope, preferences, pendingMemory, cloudError, memoryConflict,
    olderThreads, olderCursor, loadingOlder, olderError, loadingThreadId, threadError, error } = useAgentHistory();
  const paused = preferences?.some(p => p.key === "memoryMode" && p.value === "off");
  const runningIds = useAgentRunningConversations(owner);
  const { state, isMobile, setOpenMobile } = useSidebar();
  const contentId = useId();
  if (!ready || !owner) return null;
  const expanded = history.expanded && (isMobile || state !== "collapsed");
  const label = expanded ? (uiText.text(en, "collapseChatHistory")) : (uiText.text(en, "expandChatHistory"));
  const recentIds = new Set(history.conversations.map(conversation => conversation.id));
  const conversations = [...history.conversations, ...(olderThreads ?? []).filter(thread => !recentIds.has(thread.id))];
  return <>
    <SidebarMenuAction data-agent-history-toggle aria-label={label} title={label} aria-expanded={expanded} aria-controls={contentId} onClick={store.toggleExpanded}>
      <ChevronDown aria-hidden="true" className={`transition-transform motion-reduce:transition-none ${expanded ? "" : "-rotate-90"}`} />
    </SidebarMenuAction>
    <div id={contentId} data-agent-history hidden={!expanded}>
      <SidebarMenuSub>
        {conversations.map((conversation) => <SidebarMenuSubItem key={conversation.id}>
          <SidebarMenuSubButton render={<Link to="/agent" />} title={conversation.title} aria-label={conversation.title} aria-current={active && history.activeId === conversation.id ? "page" : undefined} isActive={active && history.activeId === conversation.id} onClick={() => {
            void store.select(conversation.id, runningIds.includes(conversation.id)).then(selected => {
              if (selected && isMobile) setOpenMobile(false);
            });
          }}>
            <span className="min-w-0 truncate">{conversation.title}</span>
            {runningIds.includes(conversation.id) ? <span data-agent-history-loading={conversation.id} role="status" aria-label={uiText.text(en, "generatingReply")}><Loader2 aria-hidden="true" /></span> : null}
            {loadingThreadId === conversation.id && <span role="status" aria-label={uiText.text(en, "openingThread")}><Loader2 aria-hidden="true" className="animate-spin motion-reduce:animate-none" /></span>}
          </SidebarMenuSubButton>
        </SidebarMenuSubItem>)}
        {scope && olderCursor !== null && (history.conversations.length >= AGENT_HISTORY_LIMIT || !!olderThreads?.length || olderError) &&
          <SidebarMenuSubItem>
            <button type="button" className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-60"
              disabled={loadingOlder} onClick={() => void store.loadOlderThreads()}>
              {loadingOlder && <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
              {uiText.text(en, loadingOlder ? "loadingOlderThreads" : "loadOlderThreads")}
            </button>
          </SidebarMenuSubItem>}
      </SidebarMenuSub>
      {olderError && <p role="status" className="px-4 py-1 text-xs text-muted-foreground">{uiText.text(en, "olderThreadsError")}</p>}
      {threadError && <p role="status" className="px-4 py-1 text-xs text-muted-foreground">{uiText.text(en, "threadOpenError")}</p>}
      {!!legacy?.conversations.length && <details className="py-1 text-xs" data-agent-legacy-history>
        <summary className="cursor-pointer px-4">{uiText.text(en,"legacyHistory")}</summary>
        <SidebarMenuSub>
          {legacy.conversations.map(conversation => <SidebarMenuSubItem key={conversation.id}>
            <SidebarMenuSubButton render={<Link to="/agent" />} title={conversation.title}
              aria-current={active && activeLegacyId === conversation.id ? "page" : undefined} isActive={active && activeLegacyId === conversation.id}
              onClick={() => {
                store.selectLegacy(conversation.id);
                if (isMobile) setOpenMobile(false);
              }}>
              <span className="min-w-0 truncate">{conversation.title}</span>
            </SidebarMenuSubButton>
          </SidebarMenuSubItem>)}
        </SidebarMenuSub>
      </details>}
      {scope && <details className="px-4 py-1 text-xs">
        <summary className="cursor-pointer">{uiText.text(en,"memory")}</summary>
        <label className="my-2 flex items-center justify-between gap-1">{uiText.text(en,"memoryEnabled")}
          <input type="checkbox" disabled={!!pendingMemory?.length} checked={!paused} onChange={event => void store.editPreference("memoryMode",event.target.checked ? "on" : "off")} />
        </label>
        {paused && <p className="text-[10px] leading-4 text-muted-foreground">{uiText.text(en,"memoryPaused")}</p>}
        {memoryConflict && <p role="status">{uiText.text(en,"memoryConflict")}</p>}
        {([
          ["verbosity", uiText.text(en,"verbosity"), [["concise",uiText.text(en,"concise")],["detailed",uiText.text(en,"detailed")]]],
          ["rotation", uiText.text(en,"rotation"), [["single_24","24 h"],["abc_12_6_6","12 / 6 / 6 h"],
            ["abc_12_12_12","12 / 12 / 12 h"],["main_backup_12_12",uiText.text(en,"rotationBackup")]]],
          ["layout", uiText.text(en,"layout"), [["243","243"],["252","252"],["153","153"],["333","333"],["342","342"]]],
          ["daily_login_frequency", uiText.text(en,"loginLimit"), [["1","1"],["2","2"],["3","3"],["4","4"]]],
          ["allow_two_power_plant", uiText.text(en,"twoPowerPlants"), [["yes",uiText.text(en,"accept")],["no",uiText.text(en,"decline")]]],
          ["orundum_farming", uiText.text(en,"orundum"), [["yes",uiText.text(en,"accept")],["no",uiText.text(en,"decline")]]],
          ["schedule_focus", uiText.text(en,"scheduleFocus"), [["convenience",uiText.text(en,"convenience")],["production",uiText.text(en,"production")]]],
        ] as const).map(([key,label,options]) => {
          const entry = preferences?.find(p => p.key === key);
          return <div key={key} className="my-2">
          <div className="flex items-center gap-1">
          <label className="flex min-w-0 flex-1 items-center justify-between gap-1">{label}
          <select disabled={paused || !!pendingMemory?.length} className="max-w-28 rounded border bg-background px-1 py-1" value={entry?.value ?? ""}
            onChange={event => void store.editPreference(key,event.target.value || null)}>
            <option value="">{uiText.text(en,"unset")}</option>
            {options.map(([value,text]) => <option key={value} value={value}>{text}</option>)}
          </select>
          </label>
          {entry?.value && <button type="button" disabled={!!pendingMemory?.length} className="p-1 disabled:opacity-50" aria-label={uiText.text(en,"deletePreference") + " " + label}
            title={uiText.text(en,"deletePreference")} onClick={() => void store.editPreference(key,null)}><Trash2 className="size-3" aria-hidden="true" /></button>}
          </div>
          {entry?.value && <p className="text-[10px] text-muted-foreground">{uiText.text(en,entry.scope === "user" ? "userScope" : "roleScope")} · {uiText.text(en,entry.source === "inferred" ? "inferred" : "explicit")}</p>}
          </div>;
        })}
      </details>}
      <p className="px-4 py-1 text-[10px] leading-4 text-muted-foreground">{cloudError ? uiText.text(en,"cloudError") : error ? (uiText.text(en, "historyCouldNotBeSavedKeepThisPage")) : scope ? uiText.text(en,"cloudText") : history.conversations.length ? (uiText.text(en, "thisBrowserLatest5Chats")) : (uiText.text(en, "yourChatsWillAppearHere"))}</p>
    </div>
  </>;
}
