"use client";

import { createLocalizer as createUiLocalizer } from "@riic/arknights-domain/i18n/localize";
import type UiMessages from "../../../messages/zh-CN/AK_components_agent_AgentHistoryNavigation.json";
const uiText = createUiLocalizer<typeof UiMessages>("AK_components_agent_AgentHistoryNavigation");


import { useId } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { useLocale } from "use-intl";
import { useAgentHistory } from "@/hooks/use-agent-history";
import { useAgentRunningConversations } from "./AgentRuntimeProvider";
import { SidebarMenuAction, SidebarMenuSub, SidebarMenuSubButton, SidebarMenuSubItem, useSidebar } from "@/components/ui/sidebar";

export function AgentHistoryNavigation({ active }: { active: boolean }) {
  const en = useLocale();
  const { ready, owner, history, store, scope, preferences, pendingMemory, cloudError, error } = useAgentHistory();
  const paused = preferences?.some(p => p.key === "memoryMode" && p.value === "off");
  const runningIds = useAgentRunningConversations(owner);
  const { state, isMobile, setOpenMobile } = useSidebar();
  const contentId = useId();
  if (!ready || !owner) return null;
  const expanded = history.expanded && (isMobile || state !== "collapsed");
  const label = expanded ? (uiText.text(en, "collapseChatHistory")) : (uiText.text(en, "expandChatHistory"));
  return <>
    <SidebarMenuAction data-agent-history-toggle aria-label={label} title={label} aria-expanded={expanded} aria-controls={contentId} onClick={store.toggleExpanded}>
      <ChevronDown aria-hidden="true" className={`transition-transform motion-reduce:transition-none ${expanded ? "" : "-rotate-90"}`} />
    </SidebarMenuAction>
    <div id={contentId} data-agent-history hidden={!expanded}>
      <SidebarMenuSub>
        {history.conversations.map((conversation) => <SidebarMenuSubItem key={conversation.id}>
          <SidebarMenuSubButton render={<Link to="/agent" />} title={conversation.title} aria-label={conversation.title} aria-current={active && history.activeId === conversation.id ? "page" : undefined} isActive={active && history.activeId === conversation.id} onClick={() => {
            store.select(conversation.id);
            if (isMobile) setOpenMobile(false);
          }}>
            <span className="min-w-0 truncate">{conversation.title}</span>
            {runningIds.includes(conversation.id) ? <span data-agent-history-loading={conversation.id} role="status" aria-label={uiText.text(en, "generatingReply")}><Loader2 aria-hidden="true" /></span> : null}
          </SidebarMenuSubButton>
        </SidebarMenuSubItem>)}
      </SidebarMenuSub>
      {scope && <details className="px-4 py-1 text-xs">
        <summary className="cursor-pointer">{uiText.text(en,"memory")}</summary>
        <label className="my-2 flex items-center justify-between gap-1">{uiText.text(en,"memoryEnabled")}
          <input type="checkbox" disabled={!!pendingMemory?.length} checked={!paused} onChange={event => void store.editPreference("memoryMode",event.target.checked ? "on" : "off")} />
        </label>
        <p className="text-[10px] leading-4 text-muted-foreground">{paused ? uiText.text(en,"memoryPaused") : uiText.text(en,"memoryHint")}</p>
        {([
          ["verbosity", uiText.text(en,"verbosity"), [["concise",uiText.text(en,"concise")],["detailed",uiText.text(en,"detailed")]]],
          ["rotation", uiText.text(en,"rotation"), [["single_24","24 h"],["abc_12_6_6","12 / 6 / 6 h"],
            ["abc_12_12_12","12 / 12 / 12 h"],["main_backup_12_12",uiText.text(en,"rotationBackup")]]],
          ["layout", uiText.text(en,"layout"), [["243","243"],["252","252"],["153","153"],["333","333"],["342","342"]]],
        ] as const).map(([key,label,options]) => <label key={key} className="my-2 flex items-center justify-between gap-1">
          {label}
          <select disabled={paused || pendingMemory?.includes(key) || pendingMemory?.includes("memoryMode")} className="max-w-28 rounded border bg-background px-1 py-1" value={preferences?.find(p => p.key === key)?.value ?? ""}
            onChange={event => void store.editPreference(key,event.target.value || null)}>
            <option value="">{uiText.text(en,"unset")}</option>
            {options.map(([value,text]) => <option key={value} value={value}>{text}</option>)}
          </select>
        </label>)}
      </details>}
      <p className="px-4 py-1 text-[10px] leading-4 text-muted-foreground">{cloudError ? uiText.text(en,"cloudError") : error ? (uiText.text(en, "historyCouldNotBeSavedKeepThisPage")) : scope ? uiText.text(en,"cloudText") : history.conversations.length ? (uiText.text(en, "thisBrowserLatest5Chats")) : (uiText.text(en, "yourChatsWillAppearHere"))}</p>
    </div>
  </>;
}
