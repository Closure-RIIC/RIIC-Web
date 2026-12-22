"use client";

import type { AppLocale } from "@riic/contracts/locale";
import { personaPresentation } from "@/agent-persona-presentation";
import { useLocale as useRawLocale } from "use-intl";
import { createLocalizer as createRawLocalizer, richValue } from "@riic/arknights-domain/i18n/localize";
import type RawMessages from "../../../messages/zh-CN/AK_Raw_components_agent_AgentChat.json";
const rawText = createRawLocalizer<typeof RawMessages>("AK_Raw_components_agent_AgentChat");


import { createLocalizer as createUiLocalizer } from "@riic/arknights-domain/i18n/localize";
import type UiMessages from "../../../messages/zh-CN/AK_components_agent_AgentChat.json";
const uiText = createUiLocalizer<typeof UiMessages>("AK_components_agent_AgentChat");

import { INTERNAL_ANSWER_MARKERS, sanitizeAssistantTextParts } from "@/agent-answer";
import { AGENT_ATTACHMENT_ACCEPT, AgentAttachmentClientError, isImagePart, prepareAttachmentFiles, resolveAttachmentMediaType } from "@/agent-attachments";
import { ScheduleApproval } from "./ScheduleApproval";
import { WorkbenchPageHeading } from "@/components/workbench/WorkbenchPageHeading";
import { WorkbenchCard } from "@/components/workbench/WorkbenchCard";

import { useEffect, useMemo, useRef, useState } from "react";

import { Chat, useChat } from "@ai-sdk/react";
import { type FileUIPart, type UIMessage } from "ai";
import { ArrowDown, ArrowUpRight, Bot, ChevronDown, CloudUpload, Workflow, FileText, Paperclip, Play, Plus, RotateCcw, Settings2, Trash2, Upload, X } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { useLocale, useTranslations } from "use-intl";

import { PlanArtifactView } from "@/components/agent/PlanArtifactView";
import { AgentPlanProductionSummary } from "@/components/agent/AgentPlanProductionSummary";
import { Button } from "@/components/ui/button";
import { Combobox, ComboboxContent, ComboboxTrigger, ComboboxItem, ComboboxList } from "@/components/ui/combobox";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { AgentComposerMenu } from "./AgentComposerMenu";
import { FluidOrb } from "@/components/ui/fluid-orb";
import { accountOrbColor } from "@/account-orb";
import { requestAccountSignIn } from "@riic/shell/account-sign-in";
import { AgentConversationScrollArea } from "./AgentConversationScrollArea";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ChatBubble, ChatPanel, LoadingState, PromptBar, StreamingText, ThinkingState, ToolChip } from "./beautiful/ChatPrimitives";
import dialogueStyles from "./beautiful/Dialogue.module.css";
import billingStyles from "@/components/billing/BillingPrototype.module.css";
import personaStyles from "./PersonaPreview.module.css";
import { AgentCreditBalance } from "./AgentCreditBalance";
import { subscribeBillingUpdates } from "@/lib/billing-events";
import { PersonaAvatar, readPersonaAvatar } from "./PersonaAvatar";
import { AgentAppearancePicker } from "./AgentAppearancePicker";
import { useAgentAppearance } from "./agent-appearance-store";
import { parsePersonaAvatar } from "@/agent-persona-avatar";
import { builtinAgentPersona, type AgentPersona, type BuiltinAgentPersona, type UploadedAgentPersona } from "@/agent-personas";
import { MAX_PERSONA_LENGTH, removeLocalPersona, saveLocalPersona, setAgentPersonaSelection, updateLocalPersonaAvatar, useAgentPersona } from "./agent-persona-store";
import { buildAgentDisplayTurns, continuationFor, hasActiveAgentContent, hasVisibleAgentPart, hasIncompleteAgentAnswer, readAgentReplyPersona, snapshotAgentReplyPersona } from "@/agent-response-layout";
import { agentRequestMessages, createAgentChatTransport } from "@/agent-chat-transport";
import { AGENT_INCOMPLETE_ANSWER, AGENT_INSUFFICIENT_POINTS, agentChatErrorMessage } from "@/agent-chat-errors";
import { useAgentRuntime } from "./AgentRuntimeProvider";
import { useAgentHistory } from "@/hooks/use-agent-history";
import { restoreAgentMessages, type AgentConversation } from "@/agent-history";
import { useAgentViewport } from "@/hooks/use-agent-viewport";
import { useAgentScroll } from "@/hooks/use-agent-scroll";
import { useIsMobile } from "@/hooks/use-mobile";
import { AGENT_BROADCAST_CHANNEL, agentArtifactFromOutput, requestAgentArtifactOpen } from "@/agent-artifact-bridge";
import type { AgentPlanProjection } from "@/server/agent/plan-artifact";
import type { AgentPageContext } from "@/agent-page-context";
import { AGENT_MODELS, isAgentModelId, type AgentModelChoice, type AgentModelId } from "@/agent-models";
import { AGENT_TEXT_ATTACHMENT_BYTES, AGENT_TEXT_ATTACHMENT_COUNT, AGENT_TEXT_PAYLOAD_BYTES, DEFAULT_AGENT_IMAGE_LIMITS, agentTextPayloadBytes, imageDataUrlLimit } from "@/agent-image-limits";

type AgentStatus = "loading" | "ready" | "unconfigured" | "unauthenticated" | "payment_required" | "unavailable";

type PersonaCard = UploadedAgentPersona;

const BUILTIN_PERSONA_THEMES = { blue: billingStyles.monthly, red: personaStyles.closure, yellow: personaStyles.sunny } satisfies Record<BuiltinAgentPersona["theme"], string>;
function modelAvailabilityText(choice: AgentModelChoice, locale: AppLocale) {
  const reason = choice.reason;
  return uiText.text(locale, reason === "disabled" ? "modelDisabled" : reason === "route_unconfigured" ? "modelRouteUnconfigured"
    : reason === "rate_missing" ? "modelRateMissing" : reason === "image_budget_missing" ? "modelImageBudgetMissing" : "modelUnavailable");
}

const TOOL_LABELS: Record<string, keyof typeof RawMessages> = {
  resolve_operator: "tool_resolve_operator",
  calculate_mastery: "tool_calculate_mastery",
  calculate_training: "tool_calculate_training",
  calculate_recruitment: "tool_calculate_recruitment",
  analyze_stock_and_training: "tool_analyze_stock_and_training",
  analyze_daily_production: "tool_analyze_daily_production",
  diagnose_account_health: "tool_diagnose_account_health",
  get_gacha_summary: "tool_get_gacha_summary",
  query_gacha_records: "tool_query_gacha_records",
  preview_solve_defaults: "tool_preview_solve_defaults",
  diagnose_account: "tool_diagnose_account",
  solve_schedule: "tool_solve_schedule",
  read_schedule: "tool_read_schedule",
  query_skills: "tool_query_skills",
  kb_route: "tool_kb_route",
  kb_read: "tool_kb_read",
  load_agent_skill: "tool_load_agent_skill",
};

function toolLabel(name: string, rawLocale: AppLocale): string {
  return TOOL_LABELS[name] ? rawText.text(rawLocale, TOOL_LABELS[name]) : name;
}

interface AgentToolPartView {
  type: string;
  state: "input-streaming" | "input-available" | "output-available" | "output-error";
  output?: unknown;
  errorText?: string;
}

function isToolPart(part: { type: string }): part is AgentToolPartView {
  return part.type.startsWith("tool-");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function formatEnvironmentSummary(environment: Record<string, unknown>, sources: Record<string, unknown>, locale: AppLocale = "zh-CN") {
  const labels = { sami: "sami", abyssal: "abyssal", knights: "knights", defence: "defence", attack: "attack", siracusa: "siracusa", fireworks: "fireworks" } as const;
  const groups = new Map<string, string[]>();
  for (const [key, value] of Object.entries(environment)) {
    const raw = String(sources[key] ?? "");
    const source = !raw || raw.startsWith("默认值") ? uiText.text(locale, "defaultValue") : raw === "手动指定" ? uiText.text(locale, "manualValue") : raw;
    groups.set(source, [...(groups.get(source) ?? []), `${key in labels ? uiText.text(locale, labels[key as keyof typeof labels]) : key} ${value}`]);
  }
  return [...groups].map(([source, values]) => `${source}：${values.join(locale === "en" ? ", " : "、")}`).join("；");
}

function MasteryWarnings({ warnings }: { warnings: unknown }) {
  if (!Array.isArray(warnings)) return null;
  return <>{warnings.map((value, index) => {
    const warning = asRecord(value);
    return typeof warning?.message === "string" ? <p key={index} role="status" className="text-amber-600 dark:text-amber-300">{warning.message}</p> : null;
  })}</>;
}

export function ToolResultSummary({ name, output, openLabel }: { name: string; output: unknown; openLabel?: string }) {
  const rawLocale = useRawLocale();
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const handoff = agentArtifactFromOutput(output);
  const record = asRecord(output);
  if (!record) return null;
  if (name === "solve_schedule" && record.plan) {
    const plan = asRecord(record.plan) as unknown as AgentPlanProjection;
    const summary = asRecord(plan.summary);
    return (
      <div className="grid gap-2 text-xs">
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
          <span>{rawText.rich(rawLocale, "layout", { part1: richValue((String(plan.layoutLabel ?? record.layoutPreset ?? "?"))) })}</span>
          <span>{rawText.rich(rawLocale, "operators", { part1: richValue((String(record.operatorCount ?? "?"))) })}</span>
          <span>{rawText.rich(rawLocale, "elite2RosterReady", { part1: richValue((String(summary?.tier_up_owned ?? "?"))) })}</span>
          {Array.isArray(record.tradeOrders) && record.tradeOrders.length > 0 ? (
            <span>{rawText.rich(rawLocale, "tradingOrders", { part1: richValue((record.tradeOrders.map((order) => (order === "originium" ? rawText.text(rawLocale, "originiumOrder") : rawText.text(rawLocale, "goldOrder"))).join(" / "))) })}</span>
          ) : null}
        </div>
        <AgentPlanProductionSummary production={plan.dailyProduction} />
        {handoff ? (
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              size="sm"
              className="w-fit"
              onClick={() => {
                setHandoffError(null);
                try { requestAgentArtifactOpen(handoff); }
                catch (error) { setHandoffError(error instanceof Error ? error.message : rawText.text(rawLocale, "handoffFailed")); }
              }}
            >
              {openLabel ?? rawText.text(rawLocale, "openCalculator")}<ArrowUpRight className="size-3.5" aria-hidden="true" />
            </Button>
            {handoffError ? <p role="alert" className="text-destructive">{handoffError}</p> : null}
          </div>
        ) : null}
        <details className="rounded border bg-muted/20 px-2 py-1">
          <summary className="cursor-pointer select-none text-xs font-medium">{rawText.text(rawLocale, "viewTheFullScheduleInChatSwitchBetweenShifts")}</summary>
          <div className="mt-2"><PlanArtifactView plan={plan} dense showProduction={false} /></div>
        </details>
      </div>
    );
  }
  if (name === "calculate_mastery" && record.simple && record.fast) {
    const settings = asRecord(record.settings);
    const sources = asRecord(record.settingsSources);
    const observation = asRecord(record.environmentObservation);
    return <div className="grid gap-2 text-xs">
      <p>{rawText.rich(rawLocale, "roster", { part1: richValue((String(asRecord(record.targetOperator)?.name))), part2: richValue((String(record.sourceName))) })}</p>
      <p>{rawText.rich(rawLocale, "masteryControlCenterSwapAllowanceMin", { part1: richValue((String(settings?.current))), part2: richValue((String(settings?.target))), part3: richValue((settings?.controlBonus ? "+5%" : "0%")), part4: richValue((String(sources?.controlBonus ?? uiText.text(rawLocale, "defaultValue")))), part5: richValue((String(settings?.bufferMinutes))) })}</p>
      <p>{formatEnvironmentSummary(asRecord(settings?.environment) ?? {}, asRecord(sources?.environment) ?? {}, rawLocale)}</p>
      {observation ? <><p>{rawText.rich(rawLocale, "sklandSnapshot", { part1: richValue((typeof observation.storeTs === "number" && observation.storeTs > 0 ? new Date(observation.storeTs * 1000).toLocaleString(rawLocale) : rawText.text(rawLocale, "unknownTime"))) })}</p><p className="text-amber-600 dark:text-amber-300">{String(observation.warning)}</p></> : null}
      {record.isSample === true ? <p className="text-muted-foreground">{rawText.text(rawLocale, "calculatedUsingTheAllElite2SampleRosterThis")}</p> : null}
      <MasteryWarnings warnings={record.warnings} />
      {(["simple", "fast"] as const).map((mode) => {
        const plan = asRecord(record[mode]);
        return <details key={mode} className="rounded border p-2" open={mode === "simple"}>
          <summary className="cursor-pointer">{rawText.rich(rawLocale, "swaps", { part1: richValue((mode === "simple" ? rawText.text(rawLocale, "simplePlan") : rawText.text(rawLocale, "fastPlan"))), part2: richValue((String(plan?.totalTime))), part3: richValue((String(plan?.switches))) })}</summary>
          {Array.isArray(plan?.instructions) ? plan.instructions.map((stage, index) => <ol key={index} className="mt-2 grid gap-1 border-t pt-2">
            {Array.isArray(stage) ? stage.map((step, stepIndex) => {
              const item = asRecord(step);
              const seconds = Math.ceil(Number(item?.elapsed ?? 0));
              const time = `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
              return <li key={stepIndex}>+{time} · {String(item?.text ?? "")}</li>;
            }) : null}
          </ol>) : null}
        </details>;
      })}
      <p className="text-muted-foreground">{String(record.assumptions)}</p>
    </div>;
  }
  if (name === "calculate_training" && record.operator && record.lmd && record.experience) {
    const operator = asRecord(record.operator);
    const current = asRecord(record.current);
    const target = asRecord(record.target);
    const lmd = asRecord(record.lmd);
    const experience = asRecord(record.experience);
    const shortages = Array.isArray(record.materialShortages) ? record.materialShortages : [];
    const crafts = Array.isArray(record.crafts) ? record.crafts : [];
    return <div className="grid gap-2 text-xs">
      <p>{String(operator?.name)} · {String(record.source)}{record.owned === false ? rawText.text(rawLocale, "notCurrentlyOwned") : ""}</p>
      <p>{rawText.rich(rawLocale, "currentELvTargetELv", { part1: richValue((String(current?.elite))), part2: richValue((String(current?.level))), part3: richValue((String(target?.elite))), part4: richValue((String(target?.level))) })}</p>
      <p>{rawText.rich(rawLocale, "lmdAvailableMissing", { part1: richValue((Number(lmd?.required ?? 0).toLocaleString(rawLocale))), part2: richValue((Number(lmd?.stockWithGoldBars ?? 0).toLocaleString(rawLocale))), part3: richValue((Number(lmd?.missing ?? 0).toLocaleString(rawLocale))) })}</p>
      <p>{rawText.rich(rawLocale, "expAvailableMissingAboutStrategicBattleRecords", { part1: richValue((Number(experience?.required ?? 0).toLocaleString(rawLocale))), part2: richValue((Number(experience?.stock ?? 0).toLocaleString(rawLocale))), part3: richValue((Number(experience?.missing ?? 0).toLocaleString(rawLocale))), part4: richValue((String(experience?.missingBookEquivalent))) })}</p>
      {record.hasInventoryShortage === true ? <p>{rawText.rich(rawLocale, "missingMaterials", { part1: richValue((shortages.slice(0, 8).map((value) => {
        const item = asRecord(value);
        return `${String(item?.name)} ×${String(item?.missing)}`;
      }).join("、"))), part2: richValue((shortages.length > 8 ? rawText.text(rawLocale, "remainingMaterials", { count: shortages.length }) : "")) })}</p> : <p>{rawText.text(rawLocale, "yourInventoryCoversThisTarget")}</p>}
      {crafts.length ? <details className="rounded border p-2">
        <summary className="cursor-pointer">{rawText.rich(rawLocale, "craftingSuggestions", { part1: richValue((crafts.length)) })}</summary>
        <ul className="mt-2 grid gap-1">{crafts.map((value, index) => {
          const craft = asRecord(value);
          return <li key={index}>{rawText.rich(rawLocale, "craftingCost", { part1: richValue((String(craft?.name))), part2: richValue((String(craft?.count))), part3: richValue((Number(craft?.lmd ?? 0).toLocaleString(rawLocale))) })}</li>;
        })}</ul>
      </details> : null}
      {Array.isArray(record.warnings) ? record.warnings.map((warning, index) => <p key={index} className="text-amber-600 dark:text-amber-300">{String(warning)}</p>) : null}
    </div>;
  }
  if (name === "calculate_recruitment" && Array.isArray(record.results)) {
    return <div className="grid gap-2 text-xs">
      <p>{rawText.rich(rawLocale, "recruitmentMinRoster", { part1: richValue((String(record.minutes))), part2: richValue((String(record.sourceName))) })}</p>
      {record.ownershipKnown === false ? <p className="text-muted-foreground">{rawText.text(rawLocale, "sampleRosterYourOwnershipStatusIsUnknown")}</p> : null}
      {record.results.length === 0 ? <p>{rawText.text(rawLocale, "noCombinationsMatchTheCurrentTagsAndFilters")}</p> : null}
      {record.results.map((value, index) => {
        const result = asRecord(value);
        return <details key={index} className="rounded border p-2">
          <summary className="cursor-pointer">{rawText.rich(rawLocale, "minimum", { part1: richValue((Array.isArray(result?.tags) ? result.tags.join(" + ") : "")), part2: richValue((String(result?.minimumRarity))) })}</summary>
          <p className="mt-1 leading-5">{Array.isArray(result?.operators) ? result.operators.map((value) => {
            const operator = asRecord(value);
            return `${operator?.name} ${operator?.rarity}★${operator?.ownership === "missing" ? rawText.text(rawLocale, "notOwned") : ""}`;
          }).join("、") : ""}</p>
        </details>;
      })}
      <p className="text-muted-foreground">{String(record.assumptions)}</p>
    </div>;
  }
  if (name === "diagnose_account") {
    const skland = asRecord(record.skland);
    if (!skland) return null;
    const pool = asRecord(record.operatorPool);
    if (skland.connected !== true) {
      return <div className="grid gap-1 text-xs text-muted-foreground"><p>{rawText.rich(rawLocale, "sklandDisconnected", { part1: richValue((String(skland.reason ?? ""))) })}</p><p>{rawText.rich(rawLocale, "rosterOperatorsElite2", { part1: richValue((String(pool?.sourceName ?? rawText.text(rawLocale, "unknownSource")))), part2: richValue((String(pool?.owned ?? "?"))), part3: richValue((String(pool?.elite2 ?? "?"))) })}</p></div>;
    }
    const player = asRecord(skland.player);
    const operbox = asRecord(skland.operbox);
    return (
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span>{String(player?.nickname ?? "?")}（{player?.level != null ? `Lv.${String(player.level)}` : rawText.text(rawLocale, "unknownLevel")}）</span>
        <span>{rawText.rich(rawLocale, "operatorsElite2", { part1: richValue((String(operbox?.owned ?? "?"))), part2: richValue((String(operbox?.elite2 ?? "?"))) })}</span>
        {Array.isArray(operbox?.elite2SixStarNames) ? <span>{rawText.rich(rawLocale, "6Elite2Operators", { part1: richValue((operbox.elite2SixStarNames.length)) })}</span> : null}
      </div>
    );
  }
  if (name === "resolve_operator" && record.operator) return <div className="grid gap-2 text-xs"><p className="text-muted-foreground">{String(asRecord(record.operator)?.name)}</p><MasteryWarnings warnings={record.warnings} /></div>;
  if (["kb_read", "kb_route", "query_skills", "load_agent_skill"].includes(name)) return null;
  return null;
}

function PlanningChoice({ question, options, output, selected, busy, onChoose }: {
  question: string; options: unknown[]; output: Record<string, unknown>; selected: unknown;
  busy: boolean; onChoose: (label: string, option: number) => void;
}) {
  const locale = useLocale();
  const deadline = typeof output.expiresAt === "string" ? Date.parse(output.expiresAt) : Infinity;
  const [elapsed, setElapsed] = useState(() => Date.now() >= deadline);
  const closed = typeof output.taskState === "string" && output.taskState !== "pending";
  const completed = output.retryable !== true && (closed || typeof selected === "number");
  const expired = output.taskState === "unavailable" || (!completed && elapsed);
  useEffect(() => {
    if (completed || elapsed || !Number.isFinite(deadline)) return;
    const timer = window.setTimeout(() => setElapsed(true), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [completed, deadline, elapsed]);

  return <fieldset disabled={busy || expired || completed} className="my-2 grid min-w-0 gap-2 rounded-md border bg-card p-3">
    <legend className="max-w-full break-words px-1 text-sm font-semibold">{question}</legend>
    {typeof output.basis === "string" && <p className="break-words text-xs text-muted-foreground">{output.basis}</p>}
    {options.map((label, option) => typeof label === "string" &&
      <Button key={option} type="button" variant={selected === option ? "default" : "outline"}
        disabled={typeof selected === "number" && selected !== option} className="h-auto min-h-9 whitespace-normal break-words text-left" aria-pressed={selected === option}
        onClick={() => {
          // Background tabs can delay timers past the actual deadline.
          if (Date.now() >= deadline) { setElapsed(true); return; }
          onChoose(label, option);
        }}>{label}</Button>)}
    {expired && <p role="status" className="text-xs text-muted-foreground">{uiText.text(locale, "planChoiceExpired")}</p>}
  </fieldset>;
}

export function AgentToolCard({ part, animate = false, active = true }: { part: AgentToolPartView; animate?: boolean; active?: boolean }) {
  const rawLocale = useRawLocale();
  const name = part.type.slice("tool-".length);
  const record = asRecord(part.output);
  const pending = part.state === "input-streaming" || part.state === "input-available";
  const running = active && pending;
  const interrupted = !active && pending;
  // Older local transcripts stored a user cancellation as a localized error.
  if (name === "solve_schedule" && (record?.taskState === "cancelled" || record?.error === uiText.text(rawLocale, "solveCancelled"))) {
    return <p role="status" className="text-sm text-muted-foreground">{uiText.text(rawLocale, record?.replaced === true ? "solveReplaced" : "solveCancelled")}</p>;
  }
  const failed = interrupted || part.state === "output-error" || !!record?.error;
  const knowledge = ["query_skills", "kb_route", "kb_read", "load_agent_skill"].includes(name);
  const object = name === "query_skills" ? record?.query : name === "kb_route" ? "" : record?.title;
  const safeObject = typeof object === "string" && !/[\\/\n\r]/.test(object) ? object.slice(0, 100) : "";
  const label = toolLabel(name, rawLocale);
  const suffix = knowledge && safeObject ? name === "kb_read" || name === "load_agent_skill" ? `《${safeObject}》` : ` · ${safeObject}` : "";
  return <ToolChip name={name} running={running} failed={failed} animate={animate} label={running ? rawText.text(rawLocale, "toolRunning", { label }) : interrupted ? rawText.text(rawLocale, "toolStopped", { label }) : failed ? rawText.text(rawLocale, "toolError", { label }) : rawText.text(rawLocale, "toolComplete", { label, suffix })}>
    {failed ? <p role="alert" className="text-xs text-destructive">{interrupted ? rawText.text(rawLocale, "thisRequestWasStoppedYouCanAskAgain") : knowledge ? rawText.text(rawLocale, "thisQueryHasNotFinishedPleaseTryAgainLater") : String(part.errorText ?? record?.error ?? rawText.text(rawLocale, "toolFailed"))}</p>
      : part.state === "output-available" && !knowledge ? <ToolResultSummary name={name} output={part.output} /> : undefined}
  </ToolChip>;
}

function AttachmentPreview({ file, onRemove }: { file: FileUIPart; onRemove?: () => void }) {
  const rawLocale = useRawLocale();
  const image = file.mediaType.startsWith("image/");
  return <div className="group relative flex min-w-0 items-center gap-2 rounded-xl border border-border/80 bg-background/80 px-2.5 py-2 text-xs shadow-sm">
    {image ? <img src={file.url} alt={file.filename ?? rawText.text(rawLocale, "imageAttachment")} className="size-10 shrink-0 rounded-lg object-cover" /> : <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground"><FileText className="size-5" aria-hidden="true" /></span>}
    <span className="min-w-0"><span className="block max-w-44 truncate font-medium">{file.filename ?? rawText.text(rawLocale, "unnamedFile")}</span><span className="block max-w-44 truncate text-[11px] text-muted-foreground">{image ? rawText.text(rawLocale, "image") : file.mediaType || rawText.text(rawLocale, "file")}</span></span>
    {onRemove ? <Button type="button" variant="ghost" size="icon-xs" aria-label={rawText.text(rawLocale, "removeAttachment", { name: file.filename ?? rawText.text(rawLocale, "attachment") })} className="absolute -top-1 -right-1 size-7 rounded-full border bg-background text-muted-foreground shadow-sm" onClick={onRemove}><X className="size-3" aria-hidden="true" /></Button> : null}
  </div>;
}

type AgentChatProps = {
  conversationId: string;
  initialMessages: UIMessage[];
  userName?: string;
  userId?: string;
  billingAllowed?: boolean;
  compact?: boolean;
  pageContext?: AgentPageContext | null;
  sharePageContext?: boolean;
  onSharePageContextChange?: (value: boolean) => void;
  onClose?: () => void;
};

export function AgentChat(props: AgentChatProps) {
  const history = useAgentHistory();
  const legacy = history.legacy?.conversations.find(entry => entry.id === history.activeLegacyId);
  if (!history.ready || history.history.activeId !== props.conversationId) return null;
  if (legacy) return <LegacyAgentChat entry={legacy} history={history} compact={props.compact} onClose={props.onClose} />;
  const opened = history.openedCloudThread?.id === props.conversationId ? history.openedCloudThread.messages : undefined;
  return <ActiveAgentChat {...props} openedCloudMessages={opened} />;
}

function LegacyAgentChat({ entry, history, compact, onClose }: {
  entry: AgentConversation;
  history: ReturnType<typeof useAgentHistory>;
  compact?: boolean;
  onClose?: () => void;
}) {
  const locale = useLocale();
  const [confirm, setConfirm] = useState(false);
  const messages = useMemo(() => restoreAgentMessages(entry.messages), [entry]);
  const imported = history.legacyImports?.[entry.id];
  const status = imported?.status;
  const statusKey = status === "done" ? "legacyImportDone" : status === "conflict" ? "legacyImportConflict"
    : status === "empty" ? "legacyImportEmpty" : status === "error" ? "legacyImportError" : undefined;
  return <section className={`${dialogueStyles.theme} ${dialogueStyles.chat} ${compact ? dialogueStyles.compactChat : ""}`} data-agent-chat data-agent-legacy-conversation>
    <header className="flex flex-wrap items-center gap-2 px-3 py-2">
      {!compact && <SidebarTrigger className="size-11 shrink-0 md:hidden" />}
      <div className="min-w-0 flex-1">
        <h2 className="break-words font-medium">{entry.title}</h2>
        <p className="text-xs text-muted-foreground">{uiText.text(locale, "legacyReadOnly")}</p>
      </div>
      {history.scope && status !== "done" && <Button variant="outline" size="sm" disabled={status === "pending" || status === "empty" || status === "conflict"}
        onClick={() => setConfirm(true)}><CloudUpload className="size-4" aria-hidden="true" />{uiText.text(locale, status === "pending" ? "legacyImportPending" : "legacyImport")}</Button>}
      {imported?.threadId && <Button variant="outline" size="sm" disabled={history.loadingThreadId === imported.threadId}
        onClick={() => { if (imported.threadId) void history.store.select(imported.threadId, false, true); }}>{uiText.text(locale, "legacyOpenImported")}</Button>}
      <Button variant="outline" size="icon-sm" aria-label={uiText.text(locale, "newConversation")} title={uiText.text(locale, "newConversation")} onClick={history.store.startNew}>
        <Plus className="size-4" aria-hidden="true" />
      </Button>
      {compact && <Button variant="ghost" size="icon-sm" aria-label={uiText.text(locale, "closeAssistant")} onClick={onClose}><X className="size-4" aria-hidden="true" /></Button>}
    </header>
    {statusKey && <p role="status" className="px-3 pb-2 text-xs text-muted-foreground">{uiText.text(locale, statusKey)}</p>}
    {imported?.threadId && history.threadError === imported.threadId && <p role="status" className="px-3 pb-2 text-xs text-muted-foreground">{uiText.text(locale, "legacyOpenImportedError")}</p>}
    <AgentConversationScrollArea floating={compact} className="min-h-0 flex-1" viewportClassName="grid content-start gap-4 px-3 py-4 sm:px-6">
      {messages.map(message => <article key={message.id} className="grid gap-2 break-words text-sm">
        <h3 className="font-medium">{uiText.text(locale, message.role === "user" ? "doctor" : "closureAssistant")}</h3>
        {message.parts.map((part, index) => {
          if (part.type === "text") return <p key={index} className="whitespace-pre-wrap">{part.text}</p>;
          if (part.type === "file") {
            const name = part.filename || uiText.text(locale, "legacyAttachment");
            if (/^data:image\/(?:png|jpeg|webp);base64,/.test(part.url)) {
              return <img key={index} src={part.url} alt={name} loading="lazy" className="max-h-56 max-w-full object-contain" />;
            }
            if (/^data:text\/(?:plain|markdown);base64,/.test(part.url)) {
              return <a key={index} href={part.url} download={name} className="underline">{name}</a>;
            }
            return <p key={index}>{name}</p>;
          }
          if (!isToolPart(part) || !hasVisibleAgentPart(part, false)) return null;
          const output = asRecord(part.output);
          if (output?.confirmationRequired === true &&
            (part.type === "tool-solve_schedule" || part.type === "tool-request_plan_choice")) {
            return <p key={index} className="text-xs text-muted-foreground">{uiText.text(locale, "legacyPendingTask")}</p>;
          }
          return <AgentToolCard key={index} part={part} active={false} />;
        })}
      </article>)}
    </AgentConversationScrollArea>
    <Dialog open={confirm} onOpenChange={setConfirm}>
      <DialogContent>
        <DialogHeader><DialogTitle>{uiText.text(locale, "legacyImport")}</DialogTitle></DialogHeader>
        <DialogBody><DialogDescription>{uiText.text(locale, "legacyImportDescription")}</DialogDescription></DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => setConfirm(false)}>{uiText.text(locale, "legacyImportCancel")}</Button>
          <Button onClick={() => { setConfirm(false); void history.store.importLegacy(entry.id); }}>{uiText.text(locale, "legacyImportConfirm")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </section>;
}

function ActiveAgentChat({ conversationId, initialMessages, openedCloudMessages, userName, userId, billingAllowed = false, compact = false, pageContext, sharePageContext, onSharePageContextChange, onClose }: AgentChatProps & { openedCloudMessages?: UIMessage[] }) {
  const rawLocale = useRawLocale();
  useAgentViewport(!compact);
  const isMobile = useIsMobile();
  const en = useLocale();
  const intl = useTranslations();
  const appearanceText = useTranslations("AgentAppearance");
  const { store: historyStore, scope: cloudScope, expectedScope, scopeChanged, error: historyError } = useAgentHistory();
  const [agentStatus, setAgentStatus] = useState<AgentStatus>("loading");
  const [creditRevision, setCreditRevision] = useState(0);
  useEffect(() => {
    if (agentStatus !== "payment_required") return;
    const refresh = () => setCreditRevision(value => value + 1);
    window.addEventListener("focus", refresh);
    const unsubscribe = subscribeBillingUpdates(refresh);
    return () => { window.removeEventListener("focus", refresh); unsubscribe(); };
  }, [agentStatus]);
  const [modelChoices, setModelChoices] = useState<AgentModelChoice[]>([]);
  const [selectedModel, setSelectedModel] = useState<AgentModelId>();
  const [deepPlan, setDeepPlan] = useState(false);
  const [imageMode, setImageMode] = useState<"include" | "exclude">("include");
  const [pendingModel, setPendingModel] = useState<AgentModelId>();
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<FileUIPart[]>([]);
  const [pendingAttachmentReads, setPendingAttachmentReads] = useState(0);
  const readingAttachments = pendingAttachmentReads > 0;
  const { selectedPersona, uploadedPersonas } = useAgentPersona();
  const [appearance, setAppearance] = useAgentAppearance();
  const pureMode = appearance === "glow-cloud";
  const activePersona = appearance === "plush" ? selectedPersona : null;
  const [builtinPersonas, setBuiltinPersonas] = useState<BuiltinAgentPersona[]>([]);
  const [avatarSaving, setAvatarSaving] = useState<string | null>(null);
  const [personaImporting, setPersonaImporting] = useState(false);
  const personaSaving = personaImporting || avatarSaving !== null;
  const [personaHydrated, setPersonaHydrated] = useState(false);
  const [personaOpen, setPersonaOpen] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [personaError, setPersonaError] = useState<string | null>(null);
  const [headerHidden, setHeaderHidden] = useState(false);
  const modeAnchor = useRef<HTMLButtonElement>(null);
  const touchY = useRef<number | null>(null);
  const { viewportRef: conversationRef, showLatest, followLatest, onScrollbarPointerDown } = useAgentScroll();
  const composing = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const personaInputRef = useRef<HTMLInputElement>(null);
  const personaAvatarInputRef = useRef<HTMLInputElement>(null);
  const personaAvatarIdRef = useRef<string | null>(null);
  const [restoredMessageIds] = useState(() => new Set(initialMessages.map((message) => message.id)));
  const runtime = useAgentRuntime();
  const [runtimeConversation] = useState(() => runtime.getConversation(userId ?? "anonymous", conversationId, initialMessages, historyStore.save,
    () => new Chat({ id: conversationId, messages: initialMessages, transport: createAgentChatTransport(
      version => historyStore.admitted(conversationId, version), historyStore.localCheckpoint) })));
  const { messages, setMessages, sendMessage, status, error, stop, clearError, regenerate } = useChat({
    chat: runtimeConversation.chat,
    throttle: 50,
  });
  const busy = status === "submitted" || status === "streaming";
  useEffect(() => {
    if (!openedCloudMessages || !historyStore.consumeCloudOpening(openedCloudMessages) || runtimeConversation.running) return;
    const restored = restoreAgentMessages(openedCloudMessages);
    for (const message of restored) restoredMessageIds.add(message.id);
    setMessages(restored);
  }, [historyStore, openedCloudMessages, restoredMessageIds, runtimeConversation, setMessages]);
  const personaName = pureMode ? appearanceText("glowName") : activePersona ? personaPresentation(activePersona, en).name : uiText.text(en, "closure");
  const personaTheme = pureMode ? billingStyles.monthly : activePersona?.kind === "builtin" ? BUILTIN_PERSONA_THEMES[activePersona.theme] : !activePersona ? personaStyles.closure : "";
  const personaUnavailable = activePersona?.kind === "builtin" && !builtinPersonas.some(persona => persona.id === activePersona.id);
  const displayTurns = useMemo(() => buildAgentDisplayTurns(messages, busy), [messages, busy]);
  const currentModel = modelChoices.find((choice) => choice.id === selectedModel);
  const historyImageCount = useMemo(() => messages.reduce((count, message) =>
    message.role === "user" ? count + message.parts.filter(isImagePart).length : count, 0), [messages]);
  const historyHasImages = historyImageCount > 0;
  const newImagesNeedVision = attachments.some(isImagePart) && !currentModel?.vision;
  const historyNeedsDecision = historyHasImages && imageMode === "include" && !currentModel?.vision;
  const visionModel = modelChoices.find(choice => choice.vision && choice.available);
  const imageLimits = currentModel?.imageLimits ?? visionModel?.imageLimits ?? DEFAULT_AGENT_IMAGE_LIMITS;

  const applyModel = (id: AgentModelId, images: "include" | "exclude") => {
    setSelectedModel(id); setImageMode(images); setUploadError(null);
    runtime.setRequestOptions(runtimeConversation, { ...runtimeConversation.requestOptions,
      body: { ...runtimeConversation.requestOptions?.body, model: id, images } });
    historyStore.setPreferences(conversationId, { selectedModel: id, imageMode: images });
  };
  const selectModel = (choice: AgentModelChoice) => {
    if (!choice.available || busy || runtimeConversation.running) return;
    if (!choice.vision && historyHasImages && imageMode !== "exclude") { setPendingModel(choice.id); return; }
    applyModel(choice.id, choice.vision ? "include" : imageMode);
  };
  const modelSelector = modelChoices.length ? <Combobox items={modelChoices} filteredItems={modelChoices}
    value={currentModel ?? null} itemToStringValue={(choice) => choice.label} isItemEqualToValue={(choice, value) => choice.id === value.id}
    disabled={busy} onValueChange={(choice) => { if (choice) selectModel(choice); }}>
    <ComboboxTrigger ref={modeAnchor} aria-label={uiText.text(en, "assistantModel")} className={`${dialogueStyles.modeTrigger} max-w-52`}>
      <span className="min-w-0 text-left"><span className="block truncate text-xs font-semibold">{currentModel?.label ?? uiText.text(en, "selectModel")}</span>
        <span className="block truncate text-[10px] leading-4 text-muted-foreground">{currentModel?.vision ? uiText.text(en, "visionModel") : uiText.text(en, "textModel")}</span></span>
    </ComboboxTrigger>
    <ComboboxContent anchor={modeAnchor} className="min-w-60"><ComboboxList>{(choice) => <ComboboxItem key={choice.id} value={choice} disabled={!choice.available} className="min-h-14">
      <span><span className="block font-medium">{choice.label}{choice.vision ? ` · ${uiText.text(en, "visionModel")}` : ""}</span>
        {!choice.available ? <span className="block text-xs text-muted-foreground">{modelAvailabilityText(choice, en)}</span> : null}</span>
    </ComboboxItem>}</ComboboxList></ComboboxContent>
  </Combobox> : null;

  useEffect(() => {
    const mobile = window.matchMedia("(max-width: 767px)");
    const resize = () => {
      if (!mobile.matches) setHeaderHidden(false);
    };
    resize();
    window.addEventListener("resize", resize);
    return () => { window.removeEventListener("resize", resize); };
  }, []);

  // Only deliberate reading gestures collapse the header; streaming and history
  // restoration also scroll the viewport and must not move the controls.
  const readingGesture = (delta: number) => {
    const viewport = conversationRef.current;
    if (compact || !window.matchMedia("(max-width: 767px)").matches || !viewport) return;
    if (delta < -12) setHeaderHidden(false);
    else if (delta > 12 && viewport.scrollHeight > viewport.clientHeight + 24) setHeaderHidden(true);
  };

  useEffect(() => setPersonaHydrated(true), []);

  useEffect(() => {
    if (!personaHydrated || appearance === "plush") return;
    if (!setAgentPersonaSelection(null)) setPersonaError(rawText.text(rawLocale, "personaSelectionNotSaved"));
  }, [appearance, personaHydrated, rawLocale]);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/agent/chat", { credentials: "same-origin", signal: controller.signal })
      .then(async (response) => {
        if (response.status === 401) {
          if (!controller.signal.aborted && historyStore.isCurrent()) setAgentStatus("unauthenticated");
          return;
        }
        if (controller.signal.aborted || !historyStore.isCurrent()) return;
        const saved = historyStore.getSnapshot().history.conversations.find(entry => entry.id === conversationId);
        const options = runtimeConversation.requestOptions?.body as { model?: unknown; images?: unknown } | undefined;
        const previous = options?.model ?? saved?.selectedModel;
        setImageMode((options?.images ?? saved?.imageMode) === "exclude" ? "exclude" : "include");
        if (response.status === 402) {
          // The catalog is gated at zero. A top-up may happen on another
          // device, so keep this thread's selection until the catalog returns.
          if (isAgentModelId(previous)) setSelectedModel(previous);
          setAgentStatus("payment_required");
          return;
        }
        if (!response.ok) {
          if (!controller.signal.aborted && historyStore.isCurrent()) setAgentStatus("unavailable");
          return;
        }
        const payload = (await response.json()) as {
          success?: boolean;
          data?: { enabled?: boolean; defaultModel?: AgentModelId; personas?: { id?: unknown }[]; provider?: AgentModelId | null; models?: AgentModelChoice[] };
        };
        if (!controller.signal.aborted && historyStore.isCurrent()) {
          const choices = (payload.data?.models ?? []).map(choice => ({ ...choice, available: choice.available !== false, vision: choice.vision === true }));
          setModelChoices(choices);
          const restored = choices.find(choice => choice.id === previous && choice.available);
          const fallback = choices.find(choice => choice.id === payload.data?.defaultModel && choice.available) ?? choices.find(choice => choice.available);
          setSelectedModel(restored?.id ?? fallback?.id ?? payload.data?.provider ?? undefined);
          setBuiltinPersonas((payload.data?.personas ?? []).flatMap(card => {
            const persona = builtinAgentPersona(card.id);
            return persona ? [persona] : [];
          }));
          if (payload.data?.enabled) {
            setAgentStatus("ready");
          } else {
            setAgentStatus("unconfigured");
          }
        }
      })
      .catch(() => {
        if (!controller.signal.aborted && historyStore.isCurrent()) setAgentStatus("unavailable");
      });
    return () => {
      controller.abort();
    };
  }, [runtimeConversation, creditRevision, historyStore, conversationId]);

  // 求解完成时通知同浏览器内已打开的工作台标签页（幂等，每个工具结果只广播一次）。
  // Restoring history must not re-announce old solver results to other pages.
  const broadcastRef = useRef<Set<string>>(new Set(initialMessages.flatMap((message) => message.parts.map((_, index) => `${message.id}:${index}`))));
  const channelRef = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    if (!historyStore.isCurrent() || typeof window === "undefined" || typeof BroadcastChannel === "undefined") return;
    channelRef.current ??= new BroadcastChannel(AGENT_BROADCAST_CHANNEL);
    for (const message of messages) {
      message.parts.forEach((part, partIndex) => {
        if (!isToolPart(part) || part.type !== "tool-solve_schedule" || part.state !== "output-available") return;
        const handoff = agentArtifactFromOutput(part.output);
        if (!handoff) return;
        const key = `${message.id}:${partIndex}`;
        if (broadcastRef.current.has(key)) return;
        broadcastRef.current.add(key);
        channelRef.current?.postMessage({
          type: "plan-ready",
          ...handoff,
        });
      });
    }
  }, [historyStore, messages]);

  useEffect(() => () => {
    channelRef.current?.close();
    channelRef.current = null;
  }, []);

  const submit = async (text: string, files = attachments, planChoice?: { taskId: string; option: number }) => {
    const trimmed = text.trim();
    if (readingAttachments && !planChoice) return;
    if (!historyStore.isCurrent() || scopeChanged || !userId || !expectedScope) return;
    if (!personaHydrated || personaUnavailable || (!trimmed && files.length === 0) || busy || runtimeConversation.running || agentStatus !== "ready") return;
    if (currentModel?.available === false) { setUploadError(modelAvailabilityText(currentModel, en)); return; }
    if (files.some(isImagePart) && !currentModel?.vision) return;
    if (historyNeedsDecision && selectedModel) { setPendingModel(selectedModel); return; }
    const requestMessages = agentRequestMessages([...messages, { id: "draft", role: "user", parts: [{ type: "text", text: trimmed }, ...files] }], imageMode === "exclude");
    const requestFiles = requestMessages.filter(message => message.role === "user").flatMap(message => message.parts).filter(part => part.type === "file");
    if (requestFiles.filter(isImagePart).length > imageLimits.maxImages) {
      setUploadError(uiText.text(en, "imageHistoryLimit", { count: imageLimits.maxImages })); return;
    }
    if (requestFiles.filter(part => !isImagePart(part)).length > AGENT_TEXT_ATTACHMENT_COUNT) {
      setUploadError(rawText.text(rawLocale, "textAttachmentLimit", { count: AGENT_TEXT_ATTACHMENT_COUNT })); return;
    }
    if (requestFiles.some(part => part.url.length > imageDataUrlLimit(isImagePart(part) ? imageLimits.maxImageBytes : AGENT_TEXT_ATTACHMENT_BYTES))
      || agentTextPayloadBytes(requestMessages) > AGENT_TEXT_PAYLOAD_BYTES) {
      setUploadError(uiText.text(en, "messagePayloadTooLarge")); return;
    }
    historyStore.setPreferences(conversationId, { selectedModel, imageMode });
    if (!planChoice) { setUploadError(null); setDraft(""); setAttachments([]); setDeepPlan(false); }
    followLatest();
    runtime.setRequestOptions(runtimeConversation, { body: {
      model: selectedModel, images: imageMode, expectedScope, cloudScope, cloudVersion: historyStore.cloudVersion(conversationId),
      conversationId, attemptId: crypto.randomUUID(), planChoice, deepPlan: deepPlan || undefined,
      ...(pureMode ? { persona: { kind: "none" } } : activePersona ? { persona: activePersona.kind === "builtin" ? { id: activePersona.id, kind: "builtin" } : { id: activePersona.id, name: activePersona.name, content: activePersona.content } } : {}),
      pageContext: compact && sharePageContext ? pageContext ?? null : null,
    } });
    await runtime.run(runtimeConversation, async () => {
      await sendMessage(
        { text: trimmed, files, metadata: { planChoice, replyPersona: snapshotAgentReplyPersona(activePersona, pureMode ? "pure" : undefined) } },
        runtimeConversation.requestOptions,
      );
      if (cloudScope && !planChoice) void historyStore.refreshPreferences().catch(() => {});
    });
  };

  const canContinue = !busy && !!continuationFor(messages);
  // A zero balance gates the catalog on reload. The saved model still
  // identifies the option to show when payment happens on another device.
  const canResendImages = canContinue && historyHasImages && imageMode === "include" &&
    (currentModel?.vision ?? (agentStatus === "payment_required" && selectedModel && AGENT_MODELS[selectedModel].vision));
  const retryDisabled = busy || (agentStatus !== "ready" && agentStatus !== "payment_required");
  const needsCredits = error?.message === AGENT_INSUFFICIENT_POINTS || (!busy && agentStatus === "payment_required" && messages.length > 0);
  const retryAnswer = async (resendImages = false) => {
    if (!historyStore.isCurrent() || scopeChanged || !userId || !expectedScope) return;
    if (retryDisabled || runtimeConversation.running || (resendImages && !canResendImages)) return;
    const question = [...messages].reverse().find((message) => message.role === "user");
    if (!question) return;
    if (currentModel?.available === false) { setUploadError(modelAvailabilityText(currentModel, en)); return; }
    if (agentStatus === "payment_required" && !selectedModel) { setCreditRevision(value => value + 1); return; }
    if (!canContinue && historyNeedsDecision && selectedModel && currentModel) { setPendingModel(selectedModel); return; }
    historyStore.setPreferences(conversationId, { selectedModel, imageMode });
    clearError();
    followLatest();
    const options = { body: {
      ...runtimeConversation.requestOptions?.body,
      ...(canContinue ? { deepPlan: false, planChoice: undefined } : { planChoice: asRecord(question.metadata)?.planChoice }),
      ...(readAgentReplyPersona(question.metadata).mode === "pure" ? { persona: { kind: "none" } } : {}),
      model: selectedModel, images: imageMode, expectedScope, cloudScope, cloudVersion: historyStore.cloudVersion(conversationId),
      conversationId,
      attemptId: crypto.randomUUID(),
      pageContext: compact && sharePageContext ? pageContext ?? null : null,
    } };
    // Continuing is a one-off choice. Keep the model's normal image setting
    // for the next question and for any remount after a top-up.
    runtime.setRequestOptions(runtimeConversation, options);
    await runtime.run(runtimeConversation, () => canContinue
      ? sendMessage(undefined, { body: { ...options.body, continueAnswer: true, images: resendImages ? "include" : "exclude" } })
      : regenerate({ messageId: question.id, ...options }));
    if (agentStatus === "payment_required") setCreditRevision(value => value + 1);
  };

  const removeAttachment = (index: number) => {
    setUploadError(null);
    setAttachments(current => current.filter((_, i) => i !== index));
  };

  const addFiles = async (fileList: FileList | null) => {
    if (!fileList?.length) return;
    setUploadError(null);
    const incoming = Array.from(fileList);
    const imageFiles = incoming.filter(file => resolveAttachmentMediaType(file.name, file.type)?.startsWith("image/"));
    if (imageFiles.length + attachments.filter(isImagePart).length > imageLimits.maxImages) {
      setUploadError(rawText.text(rawLocale, "imageAttachmentLimit", { count: imageLimits.maxImages }));
      return;
    }
    if (incoming.length - imageFiles.length + attachments.filter(part => !isImagePart(part)).length > AGENT_TEXT_ATTACHMENT_COUNT) {
      setUploadError(rawText.text(rawLocale, "textAttachmentLimit", { count: AGENT_TEXT_ATTACHMENT_COUNT })); return;
    }
    // File selection and drop can overlap. Keep the draft unsent until both finish.
    setPendingAttachmentReads(count => count + 1);
    try {
      const next = await prepareAttachmentFiles(incoming, imageLimits.maxImageBytes);
      if (currentModel?.vision && next.some(isImagePart)) setImageMode("include");
      setAttachments((current) => [...current, ...next]);
    } catch (error) {
      if (error instanceof AgentAttachmentClientError && error.code !== "read_failed") {
        setUploadError(rawText.text(rawLocale, "attachmentUnsupported", { name: error.filename, limit: error.maxBytes / 1024 / 1024 }));
        return;
      }
      setUploadError(rawText.text(rawLocale, "attachmentReadFailed"));
    } finally {
      setPendingAttachmentReads(count => count - 1);
    }
  };

  const selectPersona = (persona: AgentPersona | null) => {
    setPersonaError(null);
    const appearanceSaved = !persona || appearance === "plush" || setAppearance("plush");
    const personaSaved = setAgentPersonaSelection(persona);
    if (!appearanceSaved || !personaSaved) setPersonaError(rawText.text(rawLocale, "personaSelectionNotSaved"));
    return appearanceSaved && personaSaved;
  };

  const importPersona = async (file: File) => {
    if (file.size > MAX_PERSONA_LENGTH) throw new Error(rawText.text(rawLocale, "personaTooLarge"));
    const raw = await file.text();
    let content = raw.trim();
    let name = file.name.replace(/\.(md|markdown|txt|json)$/i, "") || "";
    let description = "";
    let avatarUrl: string | undefined;
    if (file.name.toLowerCase().endsWith(".json")) {
      try {
        const value = JSON.parse(raw) as Record<string, unknown>;
        name = typeof value.name === "string" ? value.name : name;
        description = typeof value.description === "string" ? value.description : description;
        avatarUrl = parsePersonaAvatar(value.avatarUrl ?? value.avatar);
        content = [value.system, value.persona, value.content, value.prompt, value.scenario].find((item) => typeof item === "string") as string ?? raw;
      } catch {
        content = raw;
      }
    }
    if (!content.trim()) throw new Error(rawText.text(rawLocale, "emptyPersona"));
    const persona: PersonaCard = { id: "upload-" + crypto.randomUUID(), name: name.slice(0, 40), description, content: content.slice(0, MAX_PERSONA_LENGTH), kind: "upload", filename: file.name, avatarUrl };
    const saved = saveLocalPersona(persona);
    const selected = selectPersona(persona);
    if (!saved) throw new Error(rawText.text(rawLocale, "personaNotSaved"));
    if (!selected) throw new Error(rawText.text(rawLocale, "personaSelectionNotSaved"));
  };

  const importPersonas = async (files: File[]) => {
    setPersonaImporting(true);
    setPersonaError(null);
    const errors: string[] = [];
    for (const file of files) {
      try { await importPersona(file); }
      catch (error) { errors.push(file.name + ": " + (error instanceof Error ? error.message : rawText.text(rawLocale, "personaReadFailed"))); }
    }
    setPersonaError(errors.length ? errors.join("\n") : null);
    setPersonaImporting(false);
  };

  const updatePersonaAvatar = (personaId: string, avatarUrl: string) => {
    setPersonaError(null);
    if (!updateLocalPersonaAvatar(personaId, avatarUrl)) setPersonaError(rawText.text(rawLocale, "avatarNotSaved"));
  };

  const importPersonaAvatar = async (personaId: string, file: File) => {
    setAvatarSaving(personaId);
    setPersonaError(null);
    try { updatePersonaAvatar(personaId, await readPersonaAvatar(file, en)); }
    catch (error) { setPersonaError(error instanceof Error ? error.message : rawText.text(rawLocale, "avatarReadFailed")); }
    finally { setAvatarSaving(null); }
  };

  const pageGuideLines = pageContext?.summary.split("\n").filter(Boolean).slice(0, 3) ?? [];
  return (
    <section className={`${dialogueStyles.theme} ${dialogueStyles.chat} ${personaTheme} ${compact ? dialogueStyles.compactChat : ""}`} data-agent-chat data-agent-compact={compact ? "true" : undefined} data-agent-persona={pureMode ? "none" : activePersona?.id ?? "default"}>
      <div className={compact ? dialogueStyles.compactHeaderSlot : dialogueStyles.headerSlot} data-agent-header-slot data-hidden={headerHidden} inert={headerHidden}>
      {compact ? <header className={dialogueStyles.compactHeader} data-agent-header>
        <div className={`${dialogueStyles.avatar} ${dialogueStyles.compactAvatar}`} aria-hidden="true" data-agent-header-avatar><PersonaAvatar name={personaName} src={activePersona?.kind === "upload" ? activePersona.avatarUrl : undefined} mascot={activePersona?.kind === "builtin" ? activePersona.avatar : undefined} size={32} active={busy} /></div>
        <p className={dialogueStyles.compactTitle}>{personaName}</p>
        <div className={dialogueStyles.compactHeaderActions}>
        <Button type="button" variant="ghost" size="icon" className={dialogueStyles.compactHeaderAction} aria-label={uiText.text(en, "newConversation")} title={uiText.text(en, "newConversation")} disabled={busy || messages.length === 0} onClick={() => { runtime.flush(); historyStore.startNew(); }}><Plus className="size-4" aria-hidden="true" /></Button>
        <Button type="button" variant="ghost" size="icon" className={dialogueStyles.compactHeaderAction} aria-label={uiText.text(en, "closeAssistant")} title={uiText.text(en, "closeAssistant")} onClick={onClose}><X className="size-4" aria-hidden="true" /></Button>
        </div>
      </header> : <header className={dialogueStyles.header} data-agent-header>
        <SidebarTrigger className="size-11 shrink-0 md:hidden" />
        <div className="min-w-0 flex-1">
          <WorkbenchPageHeading page="agent" accentColor="var(--dialogue-accent)" className="max-md:gap-1 max-md:text-sm max-md:[&>span:first-child]:hidden"><span className="md:hidden">{uiText.text(en, "closure")}</span><span className="hidden md:inline">{uiText.text(en, "closureAssistant")}</span></WorkbenchPageHeading>
          <p className="mt-2 hidden text-xs text-muted-foreground md:block">{uiText.text(en, "yourAccountBaseAndTrainingInOneConversation")}</p>
        </div>
        <div className={dialogueStyles.headerActions}>
        {modelSelector}
        <AgentCreditBalance enabled={billingAllowed && (agentStatus === "ready" || agentStatus === "payment_required" || agentStatus === "unconfigured")} busy={busy} en={en} />
        <Button type="button" variant="outline" size="sm" aria-label={uiText.text(en, "newConversation")} title={uiText.text(en, "newConversation")} className={dialogueStyles.newConversation} disabled={busy || messages.length === 0} onClick={() => { runtime.flush(); historyStore.startNew(); }}>
          <Plus className="size-4" aria-hidden="true" /><span className="max-md:hidden">{uiText.text(en, "newConversation")}</span>
        </Button>
        </div>
      </header>}
      </div>
      {compact && modelSelector ? <div className="flex min-w-0 items-center gap-2 px-3 py-1" data-agent-compact-model>{modelSelector}</div> : null}
      {compact && onSharePageContextChange ? <div className={dialogueStyles.compactContextBar}>
        <span className={dialogueStyles.compactContextLabel}><FileText size={13} aria-hidden="true" />{uiText.text(en, "pageContext")}</span>
        <label className={dialogueStyles.compactShare}>
          <input type="checkbox" checked={Boolean(sharePageContext && pageContext)} disabled={!pageContext} aria-label={uiText.text(en, "includeCurrentPageContext")} onChange={(event) => onSharePageContextChange(event.currentTarget.checked)} />
          <span>{uiText.text(en, "shareWithAssistant")}</span>
        </label>
      </div> : null}

      {historyError ? <p role="alert" className="text-xs text-destructive">{uiText.text(en, "chatHistoryCouldNotBeSavedInThis")}</p> : null}
      {scopeChanged ? <p role="alert" className="text-xs text-destructive">{uiText.text(en, "historyScopeChanged")}</p> : null}
      {agentStatus === "ready" && personaUnavailable ? <p role="alert" className="text-xs text-destructive">{uiText.text(en, "thisPersonaIsUnavailableChooseAnotherPersonaTo")}</p> : null}

      <ChatPanel
        composer={agentStatus === "ready" ? <>
          {showLatest ? <Button type="button" size="sm" variant="outline" className="absolute -top-10 left-1/2 z-10 -translate-x-1/2 rounded-full bg-background shadow-sm" onClick={followLatest}>
            <ArrowDown className="size-3.5" aria-hidden="true" />{uiText.text(en, "backToLatest")}
          </Button> : null}
          <PromptBar
            busy={busy}
            disabled={readingAttachments || !!scopeChanged || !userId || !expectedScope || !personaHydrated || personaUnavailable || currentModel?.available === false || newImagesNeedVision || (!draft.trim() && attachments.length === 0)}
            sendLabel={uiText.text(en, "sendMessage")}
            stopLabel={uiText.text(en, "stopGenerating")}
            onSend={() => void submit(draft)}
            onStop={() => stop()}
            onDrop={(event) => { event.preventDefault(); void addFiles(event.dataTransfer.files); }}
            input={{
              "aria-label": uiText.text(en, "message", { value1: personaName }),
              placeholder: isMobile ? (uiText.text(en, "askYourAssistant")) : (uiText.text(en, "askAboutYourBaseOperatorsOrNextUpgrade")),
              rows: 1,
              value: draft,
              onChange: (event) => { setDraft(event.target.value); setUploadError(null); },
              onCompositionStart: () => { composing.current = true; },
              onCompositionEnd: () => { composing.current = false; },
              onBlur: () => { composing.current = false; },
              onKeyDown: (event) => {
                if (event.key === "Enter" && !event.shiftKey && !composing.current && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                  event.preventDefault();
                  void submit(draft);
                }
              },
            }}
            attachments={attachments.length ? <div className="flex flex-wrap gap-2 p-1">{attachments.map((file, index) => <AttachmentPreview key={`${file.filename}-${index}`} file={file} onRemove={() => removeAttachment(index)} />)}</div> : undefined}
            toolbar={<>
              <AgentComposerMenu compact={compact} en={en} personaName={personaName} onAttach={() => fileInputRef.current?.click()} onPersona={() => setPersonaOpen(true)} attachmentCount={attachments.length}>
                {attachments.map((file, index) => <AttachmentPreview key={`${file.filename}-${index}`} file={file} onRemove={() => removeAttachment(index)} />)}
              </AgentComposerMenu>
              <Button type="button" size="sm" disabled={busy} variant={deepPlan ? "default" : "ghost"}
                aria-pressed={deepPlan} title={uiText.text(en, "deepPlanHint")} className={dialogueStyles.deepPlan}
                onClick={() => setDeepPlan(value => !value)}><Workflow aria-hidden="true" /><span>{uiText.text(en, "deepPlan")}</span></Button>
              <input ref={fileInputRef} type="file" aria-label={uiText.text(en, "attachFiles")} multiple accept={AGENT_ATTACHMENT_ACCEPT} className="hidden" onChange={(event) => { void addFiles(event.target.files); event.currentTarget.value = ""; }} />
              {!compact ? <Button type="button" variant="ghost" size="icon" className="hidden md:inline-flex size-9 rounded-lg text-muted-foreground" aria-label={uiText.text(en, "addAttachment")} title={uiText.text(en, "addAttachment")} onClick={() => fileInputRef.current?.click()}><Paperclip className="size-4" aria-hidden="true" /></Button> : null}
              <Button type="button" variant="ghost" size="sm" disabled={busy} className={compact ? dialogueStyles.compactPersonaButton : "hidden md:inline-flex max-w-40 rounded-lg text-xs text-muted-foreground"} aria-label={compact ? `${uiText.text(en, "persona")}：${personaName}` : undefined} onClick={() => setPersonaOpen(true)}>{compact ? null : <Settings2 className="size-3.5 shrink-0" aria-hidden="true" />}<span className="truncate">{compact ? personaName : `${uiText.text(en, "persona")}：${personaName}`}</span>{compact ? <ChevronDown className="size-3 shrink-0" aria-hidden="true" /> : null}</Button>
            </>}
          />
          {readingAttachments && <p className="mt-1 text-xs text-muted-foreground" role="status">{uiText.text(en, "readingAttachments")}</p>}
          {deepPlan && <p className="mt-1 text-xs text-muted-foreground" role="status">{uiText.text(en, "deepPlanHint")}</p>}
          {newImagesNeedVision ? <div role="status" className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><span>{uiText.text(en, "newImagesNeedVision")}</span>{visionModel ? <Button size="sm" variant="outline" disabled={busy} onClick={() => applyModel(visionModel.id, "include")}>{uiText.text(en, "switchToVision")}</Button> : <span>{uiText.text(en, "visionUnavailable")}</span>}</div> : null}
          {historyHasImages && imageMode === "exclude" ? <p role="status" className="mt-2 text-xs text-muted-foreground">{uiText.text(en, "imagesExcluded")}</p> : null}
          {currentModel?.vision && imageMode === "include" && (historyHasImages || attachments.some(isImagePart)) &&
            (!canResendImages || draft.trim() || attachments.length > 0) ? <p className="mt-2 text-xs text-muted-foreground" data-agent-image-billing>{uiText.text(en, "imageRepeatBilling")}</p> : null}
          {uploadError ? <p role="alert" className="mt-2 px-1 text-xs text-destructive">{uploadError}</p> : !compact ? <p className="mt-2 hidden flex-wrap justify-between gap-1 px-1 text-[10px] text-muted-foreground md:flex"><span>{uiText.text(en, "upTo4Attachments8MbEach")}</span><span>{uiText.text(en, "enterToSendShiftEnterForANew")}</span></p> : null}
        </> : agentStatus === "unconfigured" || agentStatus === "payment_required" ? <div className="flex justify-start">
          <Button type="button" variant="outline" className="min-h-11 rounded-full px-4" onClick={() => setPersonaOpen(true)}><Settings2 className="size-4" aria-hidden="true" />{rawText.text(rawLocale, "persona")}：{personaName}</Button>
        </div> : null}
      >
        <AgentConversationScrollArea floating={compact} onScrollbarPointerDown={onScrollbarPointerDown} className={`${compact ? dialogueStyles.compactConversation : dialogueStyles.conversation} min-h-0 flex-1 bg-transparent`} viewportClassName={`flex min-w-0 flex-col gap-6 overscroll-contain py-3 md:gap-10 md:py-8 ${compact ? "gap-4 py-2 md:gap-5 md:py-2" : ""}`} viewportProps={{ ref: conversationRef,
          onScroll: (event) => { if (event.currentTarget.scrollTop <= 0) setHeaderHidden(false); },
          onWheel: (event) => readingGesture(event.deltaY),
          onTouchStart: (event) => { touchY.current = event.touches[0]?.clientY ?? null; },
          onTouchMove: (event) => { const y = event.touches[0]?.clientY; if (y !== undefined && touchY.current !== null && Math.abs(touchY.current - y) > 12) { readingGesture(touchY.current - y); touchY.current = y; } },
          onTouchEnd: () => { touchY.current = null; },
          onKeyDown: (event) => { if (event.target === event.currentTarget) { if (event.key === "PageDown" || event.key === "ArrowDown") readingGesture(20); if (["PageUp", "ArrowUp", "Home"].includes(event.key)) readingGesture(-20); } },
          role: "region", "aria-label": uiText.text(en, "conversation"), "aria-busy": busy }}>
          {agentStatus === "loading" ? <div className={dialogueStyles.activity}><LoadingState label={uiText.text(en, "connectingToClosure")} /></div> : null}
          {agentStatus === "unconfigured" ? <div className="my-auto grid justify-items-start gap-3 text-sm"><Bot className="size-6 text-muted-foreground" aria-hidden="true" /><h2 className="font-medium">{uiText.text(en, "assistantIsNotAvailableYet")}</h2><p className="text-muted-foreground">{uiText.text(en, "theModelConnectionNeedsToBeConfiguredPlease")}</p></div> : null}
          {agentStatus === "unavailable" ? <div role="alert" className="my-auto grid justify-items-start gap-3 text-sm"><h2 className="font-medium">{uiText.text(en, "couldNotConnectToTheAssistant")}</h2><p className="text-muted-foreground">{uiText.text(en, "pleaseRefreshThePageAndTryAgain")}</p></div> : null}
          {agentStatus === "unauthenticated" ? <div className="my-auto grid justify-items-start gap-3 text-sm"><Bot className="size-6 text-muted-foreground" aria-hidden="true" /><h2 className="font-medium">{uiText.text(en, "signInToMeetClosure")}</h2><p className="text-muted-foreground">{uiText.text(en, "useYourWebsiteAccountToAccessTheAssistant")}</p><Button onClick={event => requestAccountSignIn(event.currentTarget)} size="sm" className="h-9 rounded-full px-4">{uiText.text(en, "signIn")}</Button></div> : null}
          {agentStatus === "payment_required" && !messages.length ? <div className="my-auto grid justify-items-start gap-3 text-sm"><h2 className="font-medium">{uiText.text(en, "addCreditsToGetStarted")}</h2><p className="text-muted-foreground">{agentChatErrorMessage(AGENT_INSUFFICIENT_POINTS, en)}</p>{billingAllowed ? <Button nativeButton={false} render={<Link to="/billing" />} size="sm" className={billingStyles.pill}>{uiText.text(en, "viewPaymentPlans")}</Button> : null}</div> : null}

          {messages.length === 0 && agentStatus === "ready" ? <div className={compact ? dialogueStyles.compactWelcome : "my-auto grid gap-5 py-4 sm:py-8"} data-agent-welcome>
            {compact ? <>
              <div className="grid gap-1">
                <p className="text-xs font-medium text-muted-foreground">{uiText.text(en, "pageGuide")}</p>
                <h2 className="text-xl font-medium tracking-tight">{pageContext?.title ?? (uiText.text(en, "currentPage"))}</h2>
              </div>
              {pageContext && sharePageContext ? <div className={dialogueStyles.compactContextCard} data-agent-page-guide>
                <p className={dialogueStyles.compactContextCardTitle}><FileText size={13} aria-hidden="true" />{uiText.text(en, "pageSummaryIsShared")}</p>
                {pageGuideLines.map((line, index) => <p key={`${line}-${index}`}>{line}</p>)}
              </div> : <p className="text-sm leading-6 text-muted-foreground" data-agent-page-guide>{!sharePageContext ? (uiText.text(en, "pageSharingIsOffOnlyYourMessageWill")) : (uiText.text(en, "thePageSummaryIsUnavailableYouCanStill"))}</p>}
              <p className="text-sm leading-6 text-muted-foreground">{uiText.text(en, "askAboutTheCurrentShiftRoomAssignmentsOr")}</p>
            </> : <>
              <div className="grid gap-1">
                <p className="text-xs font-medium text-muted-foreground">{uiText.text(en, "liveConversation")}</p>
                <h2 className="text-xl font-medium tracking-tight">{activePersona?.kind === "builtin" ? personaPresentation(activePersona, en).welcome : (uiText.text(en, "whatWouldYouLikeToKnow"))}</h2>
              </div>
              <p className="max-w-lg text-sm leading-6 text-muted-foreground">{uiText.text(en, "askDirectlyAboutYourAccountOperatorsOrBase")}</p>
            </>}
          </div> : null}

          {displayTurns.map((turn) => {
            if (turn.kind === "user") {
              const message = turn.message;
              const text = message.parts.filter((part) => part.type === "text").map((part) => part.text).join("");
              return <ChatBubble key={turn.key} speaker="user" name={userName?.trim() || (uiText.text(en, "doctor"))} avatar={userId ? <FluidOrb size={38} color={accountOrbColor(userId)} style={{ width: "100%", height: "100%" }} data-account-orb-color={accountOrbColor(userId)} /> : undefined}>
              {message.parts.some((part) => part.type === "file") ? <div className="mb-2 flex flex-wrap gap-2">{message.parts.filter((part) => part.type === "file").map((part, index) => <AttachmentPreview key={index} file={part} />)}</div> : null}
              {text ? <p className="whitespace-pre-wrap">{text}</p> : null}
            </ChatBubble>;
            }
            // A tall tool card can push the current speaker above the viewport.
            const latestReply = turn === displayTurns.at(-1);
            const waiting = turn.pending && (status === "submitted" || !hasActiveAgentContent(turn.messages.at(-1)));
            const builtin = builtinAgentPersona(turn.persona.mascot);
            const personaName = turn.persona.mode === "pure" ? appearanceText("glowName") : builtin ? personaPresentation(builtin, en).name : turn.persona.name ?? uiText.text(en, "closure");
            const personaAvatar = turn.persona.avatarUrl;
            const personaMascot = turn.persona.mascot;
            const replyAppearance = turn.persona.mode === "pure" ? "glow-cloud" : undefined;
            return <div key={turn.key} className={dialogueStyles.assistantTurn} data-agent-assistant-turn data-response-key={turn.key} data-pending={turn.pending}>
              {turn.messages.flatMap((message) => {
                const active = turn.pending && status !== "submitted" && message.id === messages.at(-1)?.id;
                const animate = !restoredMessageIds.has(message.id);
                const visibleTexts = sanitizeAssistantTextParts(message.parts);
                const activeAvatarIndex = active ? message.parts.reduce((last, part, index) =>
                  part.type === "text" && part.state === "streaming" && Boolean(visibleTexts[index]?.trim()) ? index : last, -1) : -1;
                const parts = message.parts.map((part, partIndex) => {
                const key = `${message.id}:${partIndex}`;
                if (part.type === "text") {
                  const visibleText = visibleTexts[partIndex] ?? "";
                  return visibleText.trim() ? <ChatBubble key={key} speaker="assistant" eagerAvatar={latestReply} name={personaName} label={uiText.text(en, "reply", { value1: personaName })} avatar={<PersonaAvatar name={personaName} src={personaAvatar} mascot={personaMascot} appearance={replyAppearance} active={partIndex === activeAvatarIndex} />}><StreamingText content={INTERNAL_ANSWER_MARKERS.test(visibleText) ? (uiText.text(en, "thisSavedReplyContainsInvalidFormattingPleaseAsk")) : visibleText} running={active && part.state === "streaming"} animate={animate} previousParts={visibleTexts.slice(0, partIndex).flatMap((prevVisible) => {
                    return prevVisible && prevVisible.trim() && !INTERNAL_ANSWER_MARKERS.test(prevVisible) ? [prevVisible] : [];
                  })} /></ChatBubble> : null;
                }
                if (part.type === "reasoning") return part.text.trim() || (active && part.state === "streaming") ? <div key={key} className={dialogueStyles.activity}><ThinkingState label={uiText.text(en, "thinking")} activeLabel={uiText.text(en, "thinking2")} running={active && part.state === "streaming"} animate={animate}>{part.text}</ThinkingState></div> : null;
                if (isToolPart(part)) {
                  if (!hasVisibleAgentPart(part, active)) return null;
                  // Keep every completed schedule in its original conversation position,
                  // including restored history, with an action that can be used again.
                  const output = asRecord(part.output);
                  if (part.type === "tool-request_plan_choice" && output?.confirmationRequired === true &&
                    typeof output.taskId === "string" && typeof output.question === "string" && Array.isArray(output.options)) {
                    const taskId = output.taskId;
                    const answer = messages.find(m => m.role === "user" && asRecord(asRecord(m.metadata)?.planChoice)?.taskId === taskId);
                    const selected = output.selected ?? asRecord(asRecord(answer?.metadata)?.planChoice)?.option;
                    return <PlanningChoice key={taskId} question={output.question} options={output.options} output={output}
                      selected={selected} busy={busy} onChoose={(label, option) => void submit(label, [], { taskId, option })} />;
                  }
                  const proposal = asRecord(output?.proposal);
                  if (part.type === "tool-solve_schedule" && output?.confirmationRequired === true && output.taskState !== "cancelled" && typeof output.taskId === "string" && proposal) {
                    return <ChatBubble key={key} speaker="assistant" eagerAvatar={latestReply} name={personaName} label={uiText.text(en, "reply", { value1: personaName })}
                      avatar={<PersonaAvatar name={personaName} src={personaAvatar} mascot={personaMascot} appearance={replyAppearance} active={false} />}>
                      <ScheduleApproval key={output.taskId} thread={conversationId} taskId={output.taskId} proposal={proposal} disabled={busy} restored={!animate || output.restore === true}
                        onDone={result => {
                          setMessages(current => current.map(m => m.id !== message.id ? m : {
                            ...m, parts: m.parts.map((p, i) => i === partIndex && isToolPart(p) ? { ...p, output: result } : p),
                          }) as UIMessage[]);
                          runtime.flush();
                        }} />
                    </ChatBubble>;
                  }
                  const handoff = part.type === "tool-solve_schedule" && part.state === "output-available" && !output?.error && output?.plan ? agentArtifactFromOutput(part.output) : null;
                  if (handoff) {
                    return <ChatBubble key={key} speaker="assistant" eagerAvatar={latestReply} name={personaName} label={uiText.text(en, "generatedSchedule")} avatar={<PersonaAvatar name={personaName} src={personaAvatar} mascot={personaMascot} appearance={replyAppearance} active={partIndex === activeAvatarIndex} />}>
                      <p className="mb-3 text-sm leading-6">{intl("App.agentArtifactBannerText", { preset: handoff.preset ? `（${handoff.preset}）` : "" })}</p>
                      <ToolResultSummary name="solve_schedule" output={part.output} openLabel={intl("App.agentArtifactOpen")} />
                    </ChatBubble>;
                  }
                  return <div key={key} className={dialogueStyles.activity}><AgentToolCard part={part} active={active} animate={animate} /></div>;
                }
                return null;
                });
                if (hasIncompleteAgentAnswer(message) && !((busy || error?.message === AGENT_INCOMPLETE_ANSWER) && message.id === messages.at(-1)?.id)) {
                  parts.push(
                    <p key={`${message.id}:incomplete`} role="status" className="text-xs text-muted-foreground">{agentChatErrorMessage(AGENT_INCOMPLETE_ANSWER, en)}</p>,
                  );
                }
                return parts;
              })}
              {waiting ? <div key="waiting" className={dialogueStyles.activity}><LoadingState label={uiText.text(en, "workingOnYourRequest")} /></div> : null}
            </div>;
          })}
          {error || needsCredits || canContinue ? <div role={error ? "alert" : undefined} className={error
            ? "grid justify-items-start gap-2 rounded-xl border border-destructive/25 bg-destructive/5 p-3 text-sm" : "grid gap-2 text-sm"}>
            {error || needsCredits ? <p className={error ? "break-words text-destructive" : "text-muted-foreground"}>
              {agentChatErrorMessage(error?.message ?? AGENT_INSUFFICIENT_POINTS, en)}
            </p> : null}
            <div className="flex flex-wrap items-center gap-2">
              {error || canContinue ? <Button variant="ghost" size="sm" disabled={retryDisabled}
                onClick={() => { void retryAnswer(); }} title={canContinue ? uiText.text(en, "continueBilling") : undefined}>
                {canContinue ? <Play className="size-3.5" aria-hidden="true" /> : <RotateCcw className="size-3.5" aria-hidden="true" />}
                {uiText.text(en, canContinue ? "continueGenerating" : "tryAgain")}
              </Button> : null}
              {canResendImages ? <Button variant="outline" size="sm" disabled={retryDisabled} onClick={() => { void retryAnswer(true); }}>
                <Paperclip className="size-3.5" aria-hidden="true" />
                {uiText.text(en, "continueWithImages")}
              </Button> : null}
              {needsCredits && billingAllowed ? <Button nativeButton={false} render={<Link to="/billing" />} variant="outline" size="sm"
                className={billingStyles.pill}>{uiText.text(en, "viewPaymentPlans")}</Button> : null}
            </div>
            {canResendImages ? <p className="text-xs leading-5 text-muted-foreground">{uiText.text(en, "continueImageBilling", { count: historyImageCount })}</p> : null}
          </div> : null}
        </AgentConversationScrollArea>
      </ChatPanel>

      <Dialog open={pendingModel !== undefined} onOpenChange={(open) => { if (!open) setPendingModel(undefined); }}>
        <DialogContent className="rounded-[16px] sm:max-w-md sm:rounded-[16px]">
          <DialogHeader className="pb-2 sm:pb-2">
            <DialogTitle className="gap-0 [&>span[aria-hidden]]:hidden">{uiText.text(en, "switchToTextTitle")}</DialogTitle>
          </DialogHeader>
          <DialogBody className="pt-0">
            <DialogDescription>{uiText.text(en, "switchToTextDescription")}</DialogDescription>
          </DialogBody>
          <DialogFooter className="flex-col items-stretch pb-5 min-[360px]:flex-row min-[360px]:items-center sm:pb-5">
            <Button variant="outline" className="min-w-0 whitespace-normal" onClick={() => setPendingModel(undefined)}>{uiText.text(en, "keepCurrentModel")}</Button>
            <Button className="min-w-0 whitespace-normal" onClick={() => { if (pendingModel) applyModel(pendingModel, "exclude"); setPendingModel(undefined); }}>{uiText.text(en, "continueWithoutImages")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={personaOpen} onOpenChange={(open) => { if (!personaSaving) setPersonaOpen(open); }}>
        <DialogContent aria-describedby={undefined} className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-[min(1160px,calc(100vw-2rem))]">
          <AgentAppearancePicker title={rawText.text(rawLocale, "persona")} closureName={uiText.text(en, "closure")} disabled={personaSaving || busy}>
            {({ appearance, onAppearanceChange, cloudCards }) => <div className="grid gap-3">
              <div className={personaStyles.cards}>{cloudCards}</div>
              <div className={personaStyles.cards}>
                {[null, ...builtinPersonas, ...uploadedPersonas].map((persona) => {
                  const selected = appearance === "plush" && (persona?.id ?? null) === (activePersona?.id ?? null);
                  const displayName = persona ? personaPresentation(persona, en).name : uiText.text(en, "closure");
                  const identity = <div className={`${personaStyles.identity} ${persona?.kind === "upload" ? personaStyles.cardIdentity : ""}`}>
                    <div className={personaStyles.portrait}>
                      <span className="block size-full" aria-hidden="true"><PersonaAvatar name={displayName} src={persona?.kind === "upload" ? persona.avatarUrl : undefined} mascot={persona?.kind === "builtin" ? persona.avatar : undefined} size={80} appearance="plush" /></span>
                      {persona?.kind === "upload" ? <button type="button" className={personaStyles.avatarUpload} disabled={personaSaving} aria-label={rawText.text(rawLocale, avatarSaving === persona.id ? "saving" : "uploadAvatar")} title={rawText.text(rawLocale, "uploadAvatar")} onClick={() => { personaAvatarIdRef.current = persona.id; personaAvatarInputRef.current?.click(); }} /> : null}
                    </div>
                    <h3 className={personaStyles.name}>{displayName}</h3>
                  </div>;
                  return <WorkbenchCard key={persona?.id ?? "default"} glass className={`${personaStyles.preview} ${!persona ? personaStyles.closure : persona.kind === "builtin" ? BUILTIN_PERSONA_THEMES[persona.theme] : ""}`} aria-label={rawText.text(en, selected ? "selectedPersonaPreview" : "personaPreview", { name: displayName })} data-persona-card={persona?.id ?? "default"} data-selected={selected ? "true" : undefined} data-persona-theme={persona?.kind === "builtin" ? persona.theme : undefined} data-persona-avatar-settings={selected ? "" : undefined}>
                    <button type="button" className={personaStyles.cardSelect} disabled={personaSaving || busy} aria-pressed={selected} aria-label={rawText.text(en, "selectPersona", { name: displayName })} onClick={() => { if (!selected) { selectPersona(persona); onAppearanceChange("plush"); } }}>{persona?.kind === "upload" ? null : identity}</button>
                    {persona?.kind === "upload" ? identity : null}
                    {persona?.kind === "upload" ? <Button type="button" variant="destructive" size="icon-xs" className={personaStyles.deletePersona} disabled={personaSaving || busy} aria-label={rawText.text(rawLocale, "removeLocalPersonaCard")} title={rawText.text(rawLocale, "removeLocalPersonaCard")} onClick={() => { setPersonaError(removeLocalPersona(persona.id) ? null : rawText.text(rawLocale, "personaRemovalNotSaved")); }}><Trash2 className="size-3" aria-hidden="true" /></Button> : null}
                  </WorkbenchCard>;
                })}
                <WorkbenchCard glass className={personaStyles.preview} aria-label={rawText.text(rawLocale, "importPersonaCard")}>
                  <button type="button" className={`${personaStyles.identity} ${personaStyles.name} ${personaStyles.importSelect}`} disabled={personaSaving} onClick={() => personaInputRef.current?.click()}>
                    {rawText.rich(rawLocale, "uploadPersonaCard", { part1: richValue((<span className={`${personaStyles.portrait} ${personaStyles.uploadPortrait}`} aria-hidden="true"><Upload className="size-6" /></span>)) })}
                  </button>
                </WorkbenchCard>
              </div>
              {uploadedPersonas.length ? <input ref={personaAvatarInputRef} aria-label={rawText.text(rawLocale, "uploadPersonaAvatar")} type="file" accept="image/png,image/jpeg,image/webp" className="hidden" disabled={personaSaving} onChange={(event) => { const file = event.target.files?.[0]; const personaId = personaAvatarIdRef.current; if (file && personaId) void importPersonaAvatar(personaId, file); event.currentTarget.value = ""; }} /> : null}
              <input ref={personaInputRef} aria-label={rawText.text(rawLocale, "uploadPersonaFile")} type="file" multiple accept=".md,.markdown,.txt,.json,text/markdown,text/plain,application/json" className="hidden" disabled={personaSaving} onChange={(event) => { const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ""; if (files.length) void importPersonas(files); }} />
              <p className="text-xs text-muted-foreground">{rawText.text(rawLocale, "localPersonaStorage")}</p>
              {personaError ? <p role="alert" className="whitespace-pre-line text-xs text-destructive">{personaError}</p> : null}
            </div>}
          </AgentAppearancePicker>
        </DialogContent>
      </Dialog>
    </section>
  );
}
