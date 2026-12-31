"use client";

import { localizedOperationError } from "@/operation-error-presentation";
import { canExportMaaPresets, type MaaDownloadVariant } from "@/calculator-maa-export";


import { lazyWithMessages } from "@/i18n/features-client";

import { useLocale, useTranslations } from "use-intl";

import { ArrowRight, Download, Ellipsis, FlaskConical, Loader2, PencilLine, RefreshCw, Search, Settings2, SlidersHorizontal, X } from "lucide-react";
import { Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { ScheduleBoard, ShiftTabs } from "@/components";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PlanResultSummarySkeleton } from "@/components/PlanResultSummarySkeleton";
import { ScheduleRunButton } from "@/components/ScheduleRunButton";

import type { FactoryRecipe, TradeOrder } from "@riic/arknights-domain/blueprint";
import { cn } from "@/lib/utils";
import type { ShiftDirection } from "@/motion";
import type { RoomRow } from "@/schedule";
import type { OperatorAssetRecord } from "@/operatorPortraits";
import { operatorsWithoutRoomSkills } from "@/layout-skill-highlight";
import type {
  BaseBlueprint,
  FeedbackData,
  OperBoxEntry,
  PublicPlanData,
  ShiftComparison,
} from "@riic/arknights-domain/types";

const PlanResultSummary = lazyWithMessages(() => import("@/components/PlanResultSummary").then((module) => ({ default: module.PlanResultSummary })), "apps/arknights/src/components/PlanResultSummary.tsx");
const PlanSupportSummary = lazyWithMessages(() => import("@/components/PlanSupportSummary").then((module) => ({ default: module.PlanSupportSummary })), "apps/arknights/src/components/PlanSupportSummary.tsx");
const UpgradeSimulationDialog = lazyWithMessages(() => import("@/components/UpgradeSimulationDialog").then((module) => ({ default: module.UpgradeSimulationDialog })), "apps/arknights/src/components/UpgradeSimulationDialog.tsx");
const DroneTargetPicker = lazyWithMessages(() => import("@/components/DroneTargetPicker").then(module => ({ default: module.DroneTargetPicker })), "apps/arknights/src/components/DroneTargetPicker.tsx");
const ScheduleImageExportAction = lazyWithMessages(() => import("@/components/ScheduleImageExportAction").then(module => ({ default: module.ScheduleImageExportAction })), "apps/arknights/src/components/ScheduleImageExportAction.tsx");
const PlanActionsDialog = lazyWithMessages(() => import("@/components/PlanActionsDialog").then(module => ({ default: module.PlanActionsDialog })), "apps/arknights/src/components/PlanActionsDialog.tsx");

function DeferredResultLoading() {
  return <PlanResultSummarySkeleton />;
}

function Panel({ children, className = "", action, title, icon }: {
  children: ReactNode;
  className?: string;
  action?: ReactNode;
  title?: string;
  icon?: ReactNode;
}) {
  return (
    <section className={cn("min-w-0 py-5", className)}>
      {title || icon || action ? (
        <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
          {title || icon ? <div className="flex min-w-0 items-start gap-2">{icon}<h2 className="text-sm font-semibold tracking-tight">{title}</h2></div> : null}
          {action ? <div className={cn("ms-auto min-w-0 max-sm:w-full", !title && !icon && "w-full")}>{action}</div> : null}
        </header>
      ) : null}
      <div>{children}</div>
    </section>
  );
}


export interface InfraCalculatorProps {
  layout: BaseBlueprint;
  result: PublicPlanData | null;
  scheduleResult: PublicPlanData | null;
  activeShift: number;
  rows: RoomRow[];
  closestComparison: ShiftComparison | null;
  resultClearNotice: string | null;
  feedbackResult: FeedbackData | null;
  operbox: OperBoxEntry[] | null;
  loading: boolean;
  canRun: boolean;
  runOutcome?: "idle" | "success" | "error";
  runCooldownSeconds: number;
  hasBox: boolean;
  feedbackDisabledForSampleBox: boolean;
  plannerReady: boolean;
  taskQueue?: {
    queuePosition: number | null;
    etaSeconds: number | null;
    pollStopped: boolean;
    error: string | null;
    resumeDisabled: boolean;
    resumeCountdown: number;
    onResumePoll: () => void;
  } | null;
  animateEmptyScheduleEntrance: boolean;
  onPlanEntranceConsumed: (revision: string) => void;
  requiresAccount?: boolean;
  accountControl?: ReactNode;
  onOpenSetup: () => void;
  upgradeSimulationOpen: boolean;
  onOpenUpgradeSimulation: () => void;
  onUpgradeSimulationOpenChange: (open: boolean) => void;
  onRun: () => void;
  onAutoDroneAllocation: () => void;
  onManualDroneAllocation: () => void;
  manualDroneSelection?: boolean;
  onSimulateUpgrades: (trialOperbox: OperBoxEntry[]) => Promise<PublicPlanData>;
  upgradeComparison: { trial: PublicPlanData } | null;
  scheduleVariant: "baseline" | "trial";
  onScheduleVariantChange: (variant: "baseline" | "trial") => void;
  onUpgradeTrialReady: (trial: PublicPlanData) => void;
  onCancelRun: () => void;
  onSetActiveShift: (shift: number) => void;
  onMarkIssue: (row: RoomRow) => void;
  onPerformanceIssue: () => void;
  onFactoryRecipeChange: (roomId: string, recipe: FactoryRecipe) => void;
  onTradeOrderChange: (roomId: string, order: TradeOrder) => void;
  onSwapOperators?: (row: RoomRow, firstSlotIndex: number, secondSlotIndex: number) => void;
  droneTargetRoomId?: string | null;
  onDroneTargetChange?: (row: RoomRow) => void;
  onEditManualSchedule: () => void;
  onDownloadMaa: (variant: MaaDownloadVariant, signal?: AbortSignal) => Promise<{ notes: string[] } | { error: string } | undefined>;
  onDownloadImage: () => Promise<void>;
  showProgressionRecalculate?: boolean;
  showManualScheduleEdit?: boolean;
  scheduleViewControl?: "tabs" | "select";
  shiftViewControl?: "tabs" | "select";
  imageExportScope?: "single" | "all";
  showFeedback?: boolean;
  showImages?: boolean;
  allowReplacementOperatorSort?: boolean;
  highlightNoLayoutSkill?: boolean;
  onClearResultNotice: () => void;
  onDismissResultClearWarning: () => void;
}

export function InfraCalculator(props: InfraCalculatorProps) {
  const intl = useTranslations();
  const locale = useLocale();
  const [dronePickerOpen, setDronePickerOpen] = useState(false);
  const {
    layout,
    result, scheduleResult, activeShift, rows,
    closestComparison,
    resultClearNotice,
    feedbackResult,
    operbox,
    loading, canRun, runCooldownSeconds, hasBox, feedbackDisabledForSampleBox, plannerReady, taskQueue, animateEmptyScheduleEntrance, onPlanEntranceConsumed, requiresAccount = false, accountControl,
    onOpenSetup, upgradeSimulationOpen, onOpenUpgradeSimulation, onUpgradeSimulationOpenChange, onRun, onAutoDroneAllocation, onManualDroneAllocation, manualDroneSelection = false, onSimulateUpgrades, upgradeComparison, scheduleVariant, onScheduleVariantChange, onUpgradeTrialReady, onCancelRun,
    onSetActiveShift, onMarkIssue, onPerformanceIssue,
    onFactoryRecipeChange, onTradeOrderChange, droneTargetRoomId, onDroneTargetChange,
    onSwapOperators,
    onEditManualSchedule, onDownloadMaa, onDownloadImage, showProgressionRecalculate = true, showManualScheduleEdit = true, scheduleViewControl = "tabs", shiftViewControl = "tabs", imageExportScope = "single", showFeedback = true, showImages = true,
    onClearResultNotice, onDismissResultClearWarning, allowReplacementOperatorSort = false, highlightNoLayoutSkill = false,
  } = props;

  // 解析与排班行一起按需加载，避免首屏重复携带 MAA 产物转换逻辑。
  const activeRoomProducts = useMemo(() => new Map(
    rows.flatMap(row => row.roomProduct ? [[row.roomId, row.roomProduct] as const] : []),
  ), [rows]);

  const eliteByOperator = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of operbox ?? []) {
      if (entry.own) map.set(entry.name, entry.elite);
    }
    return map;
  }, [operbox]);
  const levelByOperator = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of operbox ?? []) {
      if (entry.own) map.set(entry.name, entry.level);
    }
    return map;
  }, [operbox]);
  const skillProgressByOperator = useMemo(() => new Map(
    (operbox ?? []).filter((entry) => entry.own).map((entry) => [entry.name, {
      elite: entry.elite,
      level: entry.level,
    }]),
  ), [operbox]);
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false);
  const [planActionsOpen, setPlanActionsOpen] = useState(false);
  const [presetDialogOpen, setPresetDialogOpen] = useState(false);
  const [presetError, setPresetError] = useState<string | null>(null);
  const presetRequest = useRef<AbortController | null>(null);
  const [maaExporting, setMaaExporting] = useState(false);
  const [maaNotes, setMaaNotes] = useState<{ revision: string; notes: string[] } | null>(null);
  const [operatorQuery, setOperatorQuery] = useState("");
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [imageExporting, setImageExporting] = useState(false);
  const [imageExportFailed, setImageExportFailed] = useState(false);
  const [sortRoomId, setSortRoomId] = useState<string | null>(null);
  const [sortSelection, setSortSelection] = useState<{ roomId: string; slotIndex: number } | null>(null);
  const [highlightCatalog, setHighlightCatalog] = useState<readonly OperatorAssetRecord[]>([]);
  useEffect(() => {
    if (!highlightNoLayoutSkill) return;
    let active = true;
    void import("@/operatorPortraits").then(({ OPERATOR_CATALOG }) => {
      if (active) setHighlightCatalog(OPERATOR_CATALOG);
    }).catch(() => { /* Leave highlighting unavailable until the next toggle. */ });
    return () => { active = false; };
  }, [highlightNoLayoutSkill]);
  const noRoomSkillOperators = useMemo(() => operatorsWithoutRoomSkills(highlightCatalog, layout.rooms, skillProgressByOperator), [highlightCatalog, layout.rooms, skillProgressByOperator]);
  const imageExportInFlight = useRef(false);

  function toggleSortMode(row: RoomRow) {
    setSortRoomId((current) => current === row.roomId ? null : row.roomId);
    setSortSelection(null);
  }

  function handleSortSlotClick(row: RoomRow, slotIndex: number) {
    if (row.roomId !== sortRoomId || !row.operatorSlots[slotIndex]) return;
    if (!sortSelection) {
      setSortSelection({ roomId: row.roomId, slotIndex });
      return;
    }
    if (sortSelection.roomId !== row.roomId) {
      setSortSelection({ roomId: row.roomId, slotIndex });
      return;
    }
    onSwapOperators?.(row, sortSelection.slotIndex, slotIndex);
    setSortSelection(null);
  }

  async function handleImageExport() {
    if (imageExportScope === "all") return;
    if (imageExportInFlight.current) return;
    imageExportInFlight.current = true;
    setImageExporting(true);
    setImageExportFailed(false);
    try {
      await onDownloadImage();
    } catch {
      setImageExportFailed(true);
    } finally {
      imageExportInFlight.current = false;
      setImageExporting(false);
    }
  }

  const imageExportAction = scheduleResult?.schedule ? (
    <Suspense fallback={null}>
      <ScheduleImageExportAction disabled={!scheduleResult?.schedule || loading} exporting={imageExporting} scope={imageExportScope} onExport={handleImageExport} />
    </Suspense>
  ) : null;

  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchToggleRef = useRef<HTMLButtonElement>(null);
  const [shiftDirection, setShiftDirection] = useState<ShiftDirection>(0);
  const [fiammettaPortrait, setFiammettaPortrait] = useState<string | null>(null);
  const activeShiftModel = scheduleResult?.schedule.shifts[activeShift];
  const fiammettaTarget = activeShiftModel?.events?.fiammetta_applied === false
    ? undefined
    : activeShiftModel?.events?.fiammetta_target ?? undefined;
  useEffect(() => {
    let cancelled = false;
    if (!fiammettaTarget) {
      setFiammettaPortrait(null);
      return;
    }
    void import("@/operatorPortraits").then(({ operatorPortraitFor }) => {
      if (!cancelled) setFiammettaPortrait(operatorPortraitFor(fiammettaTarget) ?? null);
    });
    return () => { cancelled = true; };
  }, [fiammettaTarget]);
  const handleSetActiveShift = (nextShift: number) => {
    setSortRoomId(null);
    setSortSelection(null);
    setShiftDirection(nextShift === activeShift ? 0 : nextShift > activeShift ? 1 : -1);
    onSetActiveShift(nextShift);
  };
  const visibleVariantLabel = scheduleVariant === "trial" && upgradeComparison
    ? (intl("components_pages_InfraCalculator.progressionAdjustedPlan"))
    : (intl("components_pages_InfraCalculator.originalPlan"));
  const openProgressionAction = () => {
    setPlanActionsOpen(false);
    onOpenUpgradeSimulation();
  };
  const openManualAction = () => {
    setPlanActionsOpen(false);
    onEditManualSchedule();
  };
  const offerPresets = canExportMaaPresets(scheduleResult?.schedule);
  function changePresetDialog(open: boolean) {
    if (!open) presetRequest.current?.abort();
    setPresetError(null);
    setPresetDialogOpen(open);
  }
  async function downloadMaa(variant: MaaDownloadVariant) {
    if (!scheduleResult || maaExporting) return;
    const controller = variant === "preset" ? new AbortController() : null;
    presetRequest.current = controller;
    setMaaExporting(true);
    setPresetError(null);
    setMaaNotes(null);
    try {
      const download = await onDownloadMaa(variant, controller?.signal);
      if (!download || controller?.signal.aborted) return;
      if ("error" in download) {
        setPresetError(download.error);
        return;
      }
      setPresetDialogOpen(false);
      if (download.notes.length) setMaaNotes({ revision: scheduleResult.diagnosticId, notes: download.notes });
    } finally {
      presetRequest.current = null;
      setMaaExporting(false);
    }
  }
  const renderMaaDownload = (mobile: boolean) => (
    <div className={cn("inline-flex min-w-0", mobile && "w-full")}>
      <Button type="button" size="sm" variant="outline"
        className={cn(
          mobile && "h-auto min-h-11 min-w-0 flex-1 whitespace-normal py-2",
          offerPresets && "rounded-e-none",
          mobile && offerPresets && "px-1.5",
        )}
        disabled={!result?.schedule || maaExporting} onClick={() => void downloadMaa("standard")}>
        <Download className={mobile && offerPresets ? "max-[359px]:hidden" : undefined} />
        {mobile ? intl("components_pages_InfraCalculator.exportMaa") : intl("components_pages_InfraCalculator.exportToMaa")}
      </Button>
      {offerPresets && (
        <Button type="button" size="sm" variant="outline"
          className={cn("rounded-s-none border-s-0", mobile && "h-auto min-h-11 px-2")}
          disabled={maaExporting} aria-haspopup="dialog" aria-label={intl("components_pages_InfraCalculator.maaPresetTitle")}
          onClick={() => changePresetDialog(true)}>
          {intl("components_pages_InfraCalculator.maaPresetShort")}
        </Button>
      )}
    </div>
  );
  const renderPlanActions = (placement: "desktop" | "mobile") => placement === "desktop" ? (
    <div
      className="hidden flex-wrap items-center justify-end gap-2 md:flex"
      data-calculator-export-actions={placement}
      data-calculator-plan-actions={placement}
    >
      {operbox && showProgressionRecalculate ? (
        <Button type="button" size="sm" variant="outline" onClick={onOpenUpgradeSimulation}>
          <FlaskConical />{intl("components_pages_InfraCalculator.modifyProgressionRecalculate")}
        </Button>
      ) : null}
      {showManualScheduleEdit ? <Button type="button" size="sm" variant="outline" onClick={onEditManualSchedule}>
        <PencilLine />{intl("components_pages_InfraCalculator.editTheCurrentPlan")}<ArrowRight />
      </Button> : null}
      {renderMaaDownload(false)}
      {imageExportAction}
    </div>
  ) : (
    <div
      className="grid min-w-0 grid-cols-2 items-stretch gap-2"
      data-calculator-export-actions={placement}
      data-calculator-plan-actions={placement}
    >
      <Button type="button" size="sm" variant="outline" className="h-auto min-h-11 min-w-0 w-full whitespace-normal py-2" onClick={() => setPlanActionsOpen(true)}>
        <SlidersHorizontal />{intl("components_pages_InfraCalculator.adjustPlan")}
      </Button>
      {renderMaaDownload(true)}
      <div className="contents [&>div]:contents [&_button]:h-auto [&_button]:min-h-11 [&_button]:min-w-0 [&_button]:w-full [&_button]:whitespace-normal [&_button]:py-2">
        {imageExportAction}
      </div>
    </div>
  );

  const renderSearch = () => (
    <div className={cn("flex min-w-0 items-center gap-2 max-md:col-span-2", !mobileSearchOpen && !operatorQuery && "max-md:hidden")}>
      <label className="relative block min-w-0 flex-1">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <Input
          ref={searchInputRef}
          value={operatorQuery}
          onChange={(event) => setOperatorQuery(event.target.value)}
          placeholder={intl("components_pages_InfraCalculator.searchOperatorsOrRoomsInThisSchedule")}
          aria-label={intl("components_pages_InfraCalculator.searchOperatorsOrRoomsInThisSchedule")}
          className="h-9 pr-10 pl-9 max-md:h-11"
        />
        {operatorQuery || mobileSearchOpen ? (
          <button
            type="button"
            onClick={() => { setOperatorQuery(""); setMobileSearchOpen(false); (window.matchMedia("(max-width: 767px)").matches ? searchToggleRef : searchInputRef).current?.focus(); }}
            className="absolute top-1/2 right-0 grid size-9 -translate-y-1/2 place-items-center text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#FFD800] max-md:size-11"
            aria-label={intl("components_pages_InfraCalculator.clearScheduleSearch")}
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        ) : null}
      </label>
    </div>
  );

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === "k") {
        event.preventDefault();
        setMobileSearchOpen(true);
        requestAnimationFrame(() => searchInputRef.current?.focus());
      } else if (event.key === "Escape" && document.activeElement === searchInputRef.current) {
        setOperatorQuery("");
        setMobileSearchOpen(false);
        searchInputRef.current?.blur();
        if (window.matchMedia("(max-width: 767px)").matches) searchToggleRef.current?.focus();
      }
    };
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, []);

  return (
    <>
      <section
        className="infra-technical-canvas block"
        data-infra-canvas
      >
        <section className="min-w-0">
          <Panel
            className="min-h-[calc(100vh-112px)] max-md:pt-2"
            action={(
              <div
                className="grid w-full grid-cols-[auto_minmax(0,1fr)] items-start gap-2 md:grid-cols-[minmax(14rem,1fr)_auto_auto] md:items-center"
                data-calculator-controls
              >
                {renderSearch()}
                <div className="relative flex min-w-0 items-center gap-2 md:inline-flex md:gap-0" data-calculator-setup-group>
                <Button ref={searchToggleRef} type="button" size="icon" variant="outline" className="size-11 md:hidden" aria-label={intl("components_pages_InfraCalculator.searchOperatorsOrRoomsInThisSchedule")} aria-expanded={mobileSearchOpen || Boolean(operatorQuery)} onClick={() => { setMobileSearchOpen(true); requestAnimationFrame(() => searchInputRef.current?.focus()); }}><Search /></Button>
                <details className="shrink-0 md:hidden" data-calculator-more-tools>
                  <summary aria-label={intl("components_pages_InfraCalculator.moreTools")} title={intl("components_pages_InfraCalculator.moreTools")} className="flex size-11 cursor-pointer list-none items-center justify-center rounded-lg border border-border bg-background marker:content-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FFD800]">
                    <Ellipsis className="size-4" aria-hidden="true" />
                  </summary>
                  <div className="absolute left-0 top-[calc(100%+0.35rem)] z-30 grid w-[min(18rem,calc(100vw-1.5rem))] gap-2 border border-border bg-background p-2 shadow-lg">
                    <Button type="button" variant="ghost" className="h-11 justify-start" onClick={onOpenSetup}>
                      <Settings2 />{intl("components_pages_InfraCalculator.configureBoxBase")}
                    </Button>
                  </div>
                </details>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={accountControl
                      ? "h-9 min-w-0 rounded-r-none max-md:hidden"
                      : "h-9 min-w-0 max-md:hidden"}
                    aria-label={intl("components_pages_InfraCalculator.configureBoxAndBase")}
                    onClick={onOpenSetup}
                  >
                    <Settings2 />
                    {intl("components_pages_InfraCalculator.configureBoxBase")}
                  </Button>
                  {accountControl}
                </div>
                  <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 md:flex-nowrap">
                    {loading && taskQueue?.error ? (
                      <span className="w-full break-words text-xs text-red-300 md:w-auto" role="status">{localizedOperationError(taskQueue.error, locale)}</span>
                    ) : null}
                    {loading && taskQueue?.pollStopped ? (
                      <div className="relative max-md:w-full">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-9 max-md:h-11 max-md:w-full"
                          onClick={taskQueue.onResumePoll}
                          disabled={taskQueue.resumeDisabled}
                          aria-label={intl("components_pages_InfraCalculator.checkProgress")}
                        >
                          <RefreshCw />
                          {intl("components_pages_InfraCalculator.checkProgress")}
                        </Button>
                        {taskQueue.resumeCountdown > 0 ? (
                          <span
                            className="pointer-events-none absolute inset-0 grid place-items-center rounded-md bg-black/45 text-lg font-semibold text-white"
                            aria-hidden="true"
                          >
                            {taskQueue.resumeCountdown}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                    <ScheduleRunButton canRun={canRun} hasBox={hasBox} plannerReady={plannerReady} requiresAccount={requiresAccount} runCooldownSeconds={runCooldownSeconds} loading={loading} outcome={props.runOutcome} onRun={onRun} onCancel={() => setCancelConfirmOpen(true)} />
                  </div>
              </div>
            )}
          >
            {!scheduleResult && loading ? <DeferredResultLoading /> : null}
            {scheduleResult ? (
              <>
                <Suspense fallback={<DeferredResultLoading />}>
                  <PlanResultSummary
                    key={result?.diagnosticId ?? scheduleResult.diagnosticId}
                    profile={scheduleResult.profile}
                    schedule={scheduleResult.schedule}
                    layout={layout}
                    activeShift={activeShift}
                    comparison={closestComparison}
                    durationMs={scheduleResult.durationMs}
                    planRevision={scheduleResult.diagnosticId}
                    animationRevision={result?.diagnosticId ?? scheduleResult.diagnosticId}
                    animateEntrance={false}
                    onEntranceConsumed={onPlanEntranceConsumed}
                    onPerformanceIssue={showFeedback ? onPerformanceIssue : undefined}
                    feedbackDisabled={feedbackDisabledForSampleBox}
                    controlsSlot={(
                      <Suspense fallback={null}>
                      <PlanSupportSummary droneTargetRoomId={activeShiftModel?.events?.drone_target_room_id} layout={layout} target={fiammettaTarget} portrait={fiammettaPortrait} automatic={!manualDroneSelection} onAutomaticChange={onDroneTargetChange ? (checked) => { if (checked) onAutoDroneAllocation(); else onManualDroneAllocation(); } : undefined} onChooseFacility={() => setDronePickerOpen(true)} />
                      </Suspense>
                    )}
                  />
                </Suspense>
              </>
            ) : null}
            {imageExportFailed ? (
              <p role="alert" className="text-sm text-red-700">
                {intl("components_pages_InfraCalculator.exportImageFailed")}
              </p>
            ) : null}
            {rows.length > 0 ? <ScheduleBoard
              rows={rows}
              toolbarNoticeSlot={maaNotes && maaNotes.revision === scheduleResult?.diagnosticId ? (
                <ul className="list-inside list-disc text-xs text-muted-foreground" role="status" data-maa-lossy-notes>
                  {maaNotes.notes.map((note, index) => <li key={index}>{note}</li>)}
                </ul>
              ) : undefined}
              layout={layout}
              planRevision={scheduleResult?.diagnosticId}
              eliteByOperator={eliteByOperator}
              levelByOperator={levelByOperator}
              activeShift={activeShift}
              shiftDirection={shiftDirection}
              searchQuery={operatorQuery}
              animateInitialView={!scheduleResult && animateEmptyScheduleEntrance}
              viewControlsSlot={upgradeComparison ? (
                <Tabs
                  className="w-full sm:w-auto"
                  value={scheduleVariant}
                  onValueChange={(value) => onScheduleVariantChange(value as "baseline" | "trial")}
                >
                  <TabsList className="grid w-full grid-cols-2 sm:inline-flex sm:w-fit" aria-label={intl("components_pages_InfraCalculator.scheduleVariant")}>
                    <TabsTrigger value="baseline">{intl("components_pages_InfraCalculator.originalPlan2")}</TabsTrigger>
                    <TabsTrigger value="trial">{intl("components_pages_InfraCalculator.progressionAdjusted")}</TabsTrigger>
                  </TabsList>
                </Tabs>
              ) : undefined}
              mobileActionsSlot={scheduleResult ? renderPlanActions("mobile") : undefined}
              shiftTabsSlot={(
                <ShiftTabs shifts={scheduleResult?.schedule.shifts} profile={scheduleResult?.schedule.profile_key} active={activeShift} closest={closestComparison?.planIndex} control={shiftViewControl} onChange={handleSetActiveShift} />
              )}
              shiftInfoSlot={scheduleResult ? renderPlanActions("desktop") : undefined}
              onIssue={showFeedback ? onMarkIssue : undefined}
              feedbackDisabled={feedbackDisabledForSampleBox}
              roomProducts={activeRoomProducts}
              onFactoryRecipeChange={onFactoryRecipeChange}
              onTradeOrderChange={onTradeOrderChange}
              sortRoomId={allowReplacementOperatorSort ? sortRoomId : null}
              sortSelection={sortSelection}
              onSortToggle={allowReplacementOperatorSort && onSwapOperators ? toggleSortMode : undefined}
              onSortSlotClick={allowReplacementOperatorSort && onSwapOperators ? handleSortSlotClick : undefined}
              viewModeControl={scheduleViewControl}
              hideImages={!showImages}
              highlightNoLayoutSkill={highlightNoLayoutSkill}
              noRoomSkillOperators={noRoomSkillOperators}
              droneTargetRoomId={droneTargetRoomId}
              onDroneTargetChange={manualDroneSelection ? onDroneTargetChange : undefined}
            /> : (
              <div className="flex min-h-[420px] items-center justify-center border-y border-dashed border-border/70 py-6 text-center text-sm text-muted-foreground">
                {intl("components_pages_InfraCalculator.noLayoutRoomsToDisplay")}
              </div>
            )}
          </Panel>
          {feedbackResult ? (
            <div className="mt-3 border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700" role="status">
              {intl("components_pages_InfraCalculator.feedbackSubmittedId")}{feedbackResult.feedbackId}
            </div>
          ) : null}
        </section>
      </section>

      {dronePickerOpen && <Suspense fallback={null}><DroneTargetPicker rows={rows} targetRoomId={droneTargetRoomId} manualSelection={manualDroneSelection} onTargetChange={onDroneTargetChange} onAutoAllocation={onAutoDroneAllocation} onOpenChange={setDronePickerOpen} /></Suspense>}

      {resultClearNotice ? (() => {
        const hasRecalculatePrompt = /[。！!.]$/.test(resultClearNotice)
          || resultClearNotice.includes("重新计算")
          || resultClearNotice.includes("重新計算")
          || /recalculate/i.test(resultClearNotice);
        return (
          <aside className="fixed left-1/2 top-[max(5rem,calc(env(safe-area-inset-top)+5rem))] z-[70] w-[min(720px,calc(100vw-2rem))] -translate-x-1/2 border border-[#FFD800]/70 bg-[#313131] px-4 py-3 text-white shadow-[0_16px_44px_rgba(0,0,0,0.35)]" aria-live="polite">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <strong className="block text-sm font-semibold text-[#FFD800]">{intl("components_pages_InfraCalculator.previousResultCleared")}</strong>
                <span className="mt-0.5 block text-xs text-white/68">{resultClearNotice}{hasRecalculatePrompt ? "" : intl("components_pages_InfraCalculator.runThePlannerAgain")}</span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button type="button" size="sm" variant="ghost" className="text-white hover:bg-white/10 hover:text-white" onClick={onClearResultNotice}>{intl("components_pages_InfraCalculator.gotIt")}</Button>
                <Button type="button" size="sm" variant="outline" className="border-white/25 bg-transparent text-white hover:bg-white/10 hover:text-white" onClick={onDismissResultClearWarning}>{intl("components_pages_InfraCalculator.donTShowAgain")}</Button>
              </div>
            </div>
          </aside>
        );
      })() : null}
      {operbox && scheduleResult ? (
        <Suspense fallback={null}>
          <UpgradeSimulationDialog
            operbox={operbox}
            baseline={result ?? scheduleResult}
            open={upgradeSimulationOpen}
            showTrigger={false}
            onOpen={onOpenUpgradeSimulation}
            onOpenChange={onUpgradeSimulationOpenChange}
            onSimulate={onSimulateUpgrades}
            onTrialReady={onUpgradeTrialReady}
          />
        </Suspense>
      ) : null}
      {planActionsOpen && <Suspense fallback={null}><PlanActionsDialog hasBox={!!operbox} showProgression={showProgressionRecalculate} showManual={showManualScheduleEdit} visibleVariantLabel={visibleVariantLabel} onOpenChange={setPlanActionsOpen} onProgression={openProgressionAction} onManual={openManualAction} /></Suspense>}
      <Suspense fallback={null}>
        <Dialog open={offerPresets && presetDialogOpen} onOpenChange={changePresetDialog}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{intl("components_pages_InfraCalculator.maaPresetTitle")}</DialogTitle>
              <DialogDescription className="text-sm leading-6">
                {intl("components_pages_InfraCalculator.maaPresetSetup")}
              </DialogDescription>
            </DialogHeader>
            {presetError && (
              <p role="alert" className="px-5 text-sm leading-6 text-red-700 sm:px-7 dark:text-red-300">{presetError}</p>
            )}
            <DialogFooter className="gap-2">
              <Button type="button" variant="outline" onClick={() => changePresetDialog(false)}>
                {intl("components_pages_InfraCalculator.maaPresetCancel")}
              </Button>
              <Button type="button" disabled={!offerPresets || maaExporting} aria-busy={maaExporting} onClick={() => void downloadMaa("preset")}>
                {maaExporting ? <Loader2 className="animate-spin" /> : <Download />}
                {intl("components_pages_InfraCalculator.maaPresetDownload")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <Dialog open={cancelConfirmOpen} onOpenChange={setCancelConfirmOpen}>
          <DialogContent className="gap-5 max-sm:px-4 sm:max-w-sm sm:p-6">
            <DialogHeader className="gap-1.5 px-1 sm:px-2">
              <DialogTitle className="text-lg font-semibold">{intl("components_pages_InfraCalculator.cancelTheCurrentTask")}</DialogTitle>
              <DialogDescription className="text-sm leading-6">
                {intl("components_pages_InfraCalculator.cancelingExitsTheQueueAFutureScheduleRequestWill")}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="gap-2">
              <Button type="button" variant="outline" onClick={() => setCancelConfirmOpen(false)}>
                {intl("components_pages_InfraCalculator.keepWaiting")}
              </Button>
              <Button type="button" variant="destructive" onClick={() => {
                setCancelConfirmOpen(false);
                onCancelRun();
              }}>
                {intl("components_pages_InfraCalculator.cancelTask2")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </Suspense>
    </>
  );
}
