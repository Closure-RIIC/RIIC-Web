"use client";


import { lazyWithMessages } from "@/i18n/features-client";
import { useLocale as useRawLocale } from "use-intl";
import { createLocalizer as createRawLocalizer, richValue } from "@riic/arknights-domain/i18n/localize";
import type RawMessages from "../../../messages/zh-CN/AK_Raw_components_pages_ManualSchedulePage.json";
const rawText = createRawLocalizer<typeof RawMessages>("AK_Raw_components_pages_ManualSchedulePage");
import { createLocalizer as createUiLocalizer } from "@riic/arknights-domain/i18n/localize";
import type UiMessages from "../../../messages/zh-CN/AK_components_pages_ManualSchedulePage.json";
const uiText = createUiLocalizer<typeof UiMessages>("AK_components_pages_ManualSchedulePage");
import type { AppLocale } from "@riic/contracts/locale";
import { useTranslations, useLocale } from "use-intl";

import { ArrowLeft, Download, Ellipsis, Lock, LockOpen, Search, Settings2, Sparkles, Trash2, Upload, X } from "lucide-react";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useIsMobile } from "@/hooks/use-mobile";
import { ApiClientError, exportSchedule, importSchedule } from "@/api";
import type { ScheduleImportRequest } from "@riic/contracts/solver-http";

import type { FactoryRecipe, TradeOrder } from "@riic/arknights-domain/blueprint";
import { filterOperators, ROOM_SKILL_TAGS, type BuildingRoomPrefix } from "@/building-rooms";
import { OperatorSlot, ScheduleBoard, ShiftTabs } from "@/components";
import { FiammettaTargetChip } from "@/components/FiammettaTargetChip";
import { DroneTargetPicker } from "@/components/DroneTargetPicker";
import { FileUploadDialog } from "@/components/FileUploadDialog";
import { ManualProductionSummary } from "@/components/ManualProductionSummary";
import { PlanSupportSummary } from "@/components/PlanSupportSummary";
import { ManualScheduleRoomActions } from "@/components/ManualScheduleRoomActions";
import type { MoodBoardState } from "@/components/manual-mood/MoodSimulationPanel";
import { MoodLayerVisibilityContext, type MoodVisibilityStore } from "@/mood-view-store";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { SkeletonSuspense } from "@/components/ui/skeleton-swap";
import { TooltipProvider } from "@/components/ui/tooltip";
import { downloadJson } from "@/download";
import type { SchedulePosterDocument } from "@/schedule-poster-document";
import { assignPosterDormOperator } from "@/schedule-poster-dorm";
import { defaultPosterOperator, posterOperators } from "@/schedule-poster-operators";
import { POSTER_STORAGE_KEY, POSTER_WORKING_COPY_KEY } from "@/schedule-poster-storage";
import type { PosterTarget } from "@/components/schedule-poster/SchedulePoster";
import {
  buildManualEvaluationKey,
  buildManualExportRequest,
  isManualResultOutdated,
  type ManualPlanResult,
} from "@/manual-plan-result";
import { buildManualScheduleContext, type AgentPageContext } from "@/agent-page-context";
import { loadManualEvaluationCache } from "@/manual-evaluation-cache";
import { localizedOperatorName, localizedRoomTitle } from "@/i18n/game-data";
import { useGameCatalog } from "@/i18n/game-data-client";
import {
  assignManualOperator,
  buildManualEditorRows,
  canonicalJsonStringify,
  clearManualRoom,
  clearManualShift,
  createManualScheduleDraft,
  createManualScheduleDraftFromImportResponse,
  dormSlotLocksAt,
  formatManualShiftDuration,
  inferCycleCountFromDormLocks,
  inspectManualScheduleStorage,
  isDormOperatorLocked,
  manualShiftTimeRanges,
  manualRoomCapacity,
  parseDormLock,
  persistManualScheduleDraft,
  reconcileManualScheduleDraft,
  resizeManualScheduleDraft,
  restPreviousShiftOperators,
  scheduledShiftWithDormLocks,
  setManualDormAutofill,
  setManualDroneTarget,
  setManualRoomSkillEfficiency,
  setManualRoomProduct,
  swapManualOperators,
  toggleDormOperatorLock,
  toggleManualDormLock,
  withPrunedDormLocks,
  type ManualOperatorConflict,
  type ManualScheduleDraft,
  type ManualScheduleMode,
} from "@/manual-schedule";
import { MOOD_STORAGE_KEY, readSettings } from "@/mood-simulation/settings";
import { BUILDING_SKILL_CATALOG, OPERATOR_CATALOG, operatorPortraitFor, operatorPresentationFor } from "@/operatorPortraits";
import { addOperatorPresentations } from "@/schedule-presentation";
import { type RoomRow } from "@/schedule";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";
import { DEFAULT_MANUAL_SHIFT_START_TIME, MANUAL_SCHEDULE_STORAGE_KEY } from "@/manual-schedule-config";

const ScrollArea = lazyWithMessages(() => import("@/components/ui/scroll-area").then((module) => ({ default: module.ScrollArea })), "apps/arknights/src/components/ui/scroll-area.tsx");
const PosterWorkbench = lazyWithMessages(() => import("@/components/schedule-poster/PosterWorkbench"), "apps/arknights/src/components/schedule-poster/PosterWorkbench.tsx");
const MoodSimulationPanel = lazyWithMessages(() => import("@/components/manual-mood/MoodSimulationPanel"), "apps/arknights/src/components/manual-mood/MoodSimulationPanel.tsx");
const OperatorRarityFilter = lazyWithMessages(() => import("@/components/operators/OperatorPickerParts").then(module => ({ default: module.OperatorRarityFilter })), "apps/arknights/src/components/operators/OperatorPickerParts.tsx");
const OperatorSearch = lazyWithMessages(() => import("@/components/operators/OperatorPickerParts").then(module => ({ default: module.OperatorSearch })), "apps/arknights/src/components/operators/OperatorPickerParts.tsx");
const Pagination = lazyWithMessages(() => import("@/components/skill-query/Pagination").then(module => ({ default: module.Pagination })), "apps/arknights/src/components/skill-query/Pagination.tsx");
const SkillFilterRow = lazyWithMessages(() => import("@/components/skill-query/SkillFilterRow").then(module => ({ default: module.SkillFilterRow })), "apps/arknights/src/components/skill-query/SkillFilterRow.tsx");
const SkillRoomTagBar = lazyWithMessages(() => import("@/components/skill-query/SkillRoomTagBar").then(module => ({ default: module.SkillRoomTagBar })), "apps/arknights/src/components/skill-query/SkillRoomTagBar.tsx");
const SkillTagBar = lazyWithMessages(() => import("@/components/skill-query/SkillTagBar").then(module => ({ default: module.SkillTagBar })), "apps/arknights/src/components/skill-query/SkillTagBar.tsx");
const MaaImportDialog = lazyWithMessages(() => import("@/components/MaaImportDialog").then(module => ({ default: module.MaaImportDialog })), "apps/arknights/src/components/MaaImportDialog.tsx");
const MANUAL_PICKER_PAGE_SIZE = 24;
const ROOM_GROUP_TO_SKILL_PREFIX: Readonly<Partial<Record<RoomRow["group"], BuildingRoomPrefix>>> = {
  control: "control",
  power: "power",
  manufacture: "manu",
  trading: "trade",
  dormitory: "dorm",
  hire: "hire",
  meeting: "meet",
  training: "train",
  processing: "workshop",
};
const OPERATOR_CATALOG_BY_ID = new Map(OPERATOR_CATALOG.map((operator) => [operator.id, operator]));
const OPERATOR_CATALOG_BY_NAME = new Map(OPERATOR_CATALOG.map((operator) => [operator.name, operator]));

export interface ManualSchedulePageProps {
  /** Development showcases can use the real editor without touching saved drafts. */
  persistDraft?: boolean;
  initialPosterDocument?: SchedulePosterDocument | null;
  onImportPoster?: (document: SchedulePosterDocument) => void;
  onPosterWorkingDocumentChange?: (document: SchedulePosterDocument | null) => void;
  posterWorkingBox?: OperBoxEntry[] | null;
  onPosterWorkingBoxChange?: (operators: OperBoxEntry[] | null) => void;
  posterWorkingLayout?: BaseBlueprint | null;
  onPosterWorkingLayoutChange?: (layout: BaseBlueprint | null) => void;
  posterWorkingDraft?: ManualScheduleDraft | null;
  onPosterWorkingDraftChange?: (draft: ManualScheduleDraft | null) => void;
  posterWorkingShiftDurations?: number[] | null;
  onPosterWorkingShiftDurationsChange?: (durations: number[] | null) => void;
  posterWorkingShiftStartTime?: string | null;
  onPosterWorkingShiftStartTimeChange?: (startTime: string | null) => void;
  posterWorkingScheduleMode?: ManualScheduleMode | null;
  onPosterWorkingScheduleModeChange?: (mode: ManualScheduleMode | null) => void;
  posterWorkingFiammettaEnabled?: boolean | null;
  onPosterWorkingFiammettaEnabledChange?: (enabled: boolean | null) => void;
  onPosterEfficiencyModeChange?: (mode: "native" | "manual") => void;
  peekPendingPosterResume?: (targetKey: string) => boolean;
  consumePendingPosterResume?: (targetKey: string) => {
    returnHref: string;
    targetKey: string;
    document: SchedulePosterDocument;
    box: OperBoxEntry[];
    layout: BaseBlueprint;
    draft: ManualScheduleDraft;
    shiftDurations: number[];
    shiftStartTime: string;
    scheduleMode: ManualScheduleMode;
    fiammettaEnabled: boolean;
  } | null;
  onPosterTargetSwitched?: (nextTargetKey: string) => void;
  onPosterTargetCleared?: () => void;
  onPosterDocumentReplacing?: () => void;
  onExitPosterWorkingCopy?: () => void;
  layout: BaseBlueprint;
  operbox: OperBoxEntry[] | null;
  /** R4.2 个人 Box 继承预留接入口（合流树负责最终连线）。 */
  personalOperbox?: OperBoxEntry[] | null;
  onInheritPersonalBox?: () => void;
  authenticated?: boolean;
  authPending?: boolean;
  onRequireWebsiteAccount?: () => void;
  sourceName: string | null;
  shiftDurations: number[];
  shiftStartTime: string;
  scheduleMode: ManualScheduleMode;
  fiammettaEnabled: boolean;
  initialDraft: ManualScheduleDraft | null;
  restorationReady: boolean;
  onInitialDraftConsumed: () => void;
  result: ManualPlanResult | null;
  onAgentContextChange?: (context: AgentPageContext | null) => void;
  evaluationPending: boolean;
  onEvaluate: (input: { draft: ManualScheduleDraft; layout?: BaseBlueprint; operbox?: OperBoxEntry[]; cycles?: number | null; evaluationKey?: string; persistCache?: boolean }) => Promise<ManualPlanResult | void>;
  onPaperEvaluate: (input: { draft: ManualScheduleDraft; layout?: BaseBlueprint; operbox?: OperBoxEntry[]; cycles?: number | null; evaluationKey?: string; persistCache?: boolean }) => Promise<ManualPlanResult | void>;
  onRestoreEvaluation: (result: ManualPlanResult) => void;
  onOpenCalculator: () => void;
  onShiftDurationsChange: (durations: number[]) => void;
  onShiftStartTimeChange: (startTime: string) => void;
  onScheduleModeChange: (mode: ManualScheduleMode) => void;
  onImportedLayoutChange: (layout: BaseBlueprint) => void;
  onFiammettaEnabledChange: (enabled: boolean) => void;
  onOpenSetup: () => void;
  onDraftChange?: (draft: ManualScheduleDraft) => void;
  manualProductChangeRequest?: {
    shiftIndex: number;
    roomId: string;
    product: import("@riic/arknights-domain/types").RoomProduct;
    token: number;
    target: "personal" | "poster";
    posterEpoch?: number;
  } | null;
  onManualProductChangeRequestConsumed?: (token: number) => void;
  posterWorkingEpoch?: number | null;
  getPosterContextRevision?: () => number;
  onRegisterPosterEvalInvalidator?: (listener: () => void) => () => void;
  generateMaaPresetQueues: boolean;
  strictMaaOperatorOrder: boolean;
  allowReplacementOperatorSort: boolean;
  scheduleViewControl?: "tabs" | "select";
  shiftViewControl?: "tabs" | "select";
  showImages?: boolean;
  showMower?: boolean;
}

type PickerTarget =
  | { kind: "slot"; roomId: string; slotIndex: number; posterDormSlot?: number }
  | { kind: "poster-hanger"; shift: number }
  | { kind: "fiammetta" };

type PendingMove = {
  operator: string;
  target: Extract<PickerTarget, { kind: "slot" }>;
  conflict: ManualOperatorConflict;
};


type MaaImportPreview = {
  format: "maa" | "mower";
  fileName: string;
  draft: ManualScheduleDraft;
  layout: BaseBlueprint;
  sourceShiftCount: number;
  importedShiftCount: number;
  sourceAssignmentCount: number;
  importedAssignmentCount: number;
};

function countDraftAssignments(draft: ManualScheduleDraft): number {
  return draft.shifts.reduce((total, shift) => total + Object.values(shift.rooms).reduce(
    (roomTotal, room) => roomTotal + room.operators.filter(Boolean).length,
    0,
  ), 0);
}

function ManualOperatorChoice({
  operator,
  selected,
  selectionNumber,
  assignmentLabel,
  en,
  tooltipDisabled,
  onChoose,
}: {
  operator: OperBoxEntry;
  selected: boolean;
  selectionNumber?: number;
  assignmentLabel?: string;
  en: AppLocale;
  tooltipDisabled: boolean;
  onChoose: () => void;
}) {
  const intl = useTranslations();
  const gameCatalog = useGameCatalog();
  const displayName = localizedOperatorName(operator.name, en, gameCatalog);
  const presentation = operatorPresentationFor({ name: operator.name, id: operator.id });
  return (
    <div
      className={`relative flex min-h-[calc(var(--manual-picker-portrait-size)+2.5rem)] flex-col items-center justify-start rounded-[4px] py-1 transition-colors hover:bg-muted/45 [&_.infra-operator-slot]:[--operator-slot-size:var(--manual-picker-portrait-size)] ${selected ? "bg-[#FFD800]/12 ring-2 ring-[#FFD800] ring-offset-1 ring-offset-background" : ""}`}
      data-manual-operator-choice
      data-current-selection={selected ? "" : undefined}
      onDragStart={(event) => event.preventDefault()}
    >
      <span className={`mb-1 block h-4 max-w-full truncate text-center text-[11px] font-medium leading-4 ${assignmentLabel ? "text-popover-foreground" : "invisible"}`}>
        {assignmentLabel ?? intl("components_pages_ManualSchedulePage.unassigned")}
      </span>
      <div className="relative">
        <OperatorSlot
          slot={{
            name: operator.name,
            label: displayName,
            portrait: presentation.portrait,
            profession: presentation.operator?.profession,
          }}
          elite={operator.elite}
          operatorLevel={operator.level}
          showSkillTooltip
          selectionMode
          tooltipDisabled={tooltipDisabled}
          onActivate={onChoose}
        />
        {selectionNumber ? <span data-selection-number className="pointer-events-none absolute right-0 top-0 z-10 grid size-5 place-items-center rounded-full bg-[#FFD800] text-[11px] font-bold text-[#313131] shadow-sm">{selectionNumber}</span> : null}
      </div>
    </div>
  );
}
export function ManualSchedulePage({
  persistDraft = true,
  initialPosterDocument,
  onImportPoster,
  onPosterWorkingDocumentChange,
  onPosterWorkingBoxChange,
  onPosterDocumentReplacing,
  onPosterEfficiencyModeChange,
  layout,
  operbox: sourceOperbox,
  authenticated,
  authPending,
  onRequireWebsiteAccount,
  sourceName,
  shiftDurations,
  shiftStartTime,
  scheduleMode,
  fiammettaEnabled,
  initialDraft,
  restorationReady,
  onInitialDraftConsumed,
  result: suppliedResult,
  onAgentContextChange,
  evaluationPending,
  onEvaluate,
  onPaperEvaluate,
  onRestoreEvaluation,
  onOpenCalculator,
  onShiftDurationsChange,
  onShiftStartTimeChange,
  onScheduleModeChange,
  onImportedLayoutChange,
  onFiammettaEnabledChange,
  onOpenSetup,
  onDraftChange,
  manualProductChangeRequest,
  onManualProductChangeRequestConsumed,
  posterWorkingEpoch,
  generateMaaPresetQueues,
  strictMaaOperatorOrder,
  allowReplacementOperatorSort,
  scheduleViewControl = "tabs",
  shiftViewControl = "tabs",
  showImages = true,
  showMower = false,
}: ManualSchedulePageProps) {
  const rawLocale = useRawLocale();
  const intl = useTranslations();
  const skillFilters = useTranslations("SkillFilters");
  const locale = useLocale();
  const gameCatalog = useGameCatalog();
  const en = locale;
  // Language changes update copy without reloading or overwriting in-progress work.
  const languageEffectRef = useRef({ intl, en });
  useEffect(() => { languageEffectRef.current = { intl, en }; }, [intl, en]);
  const [draft, setDraft] = useState<ManualScheduleDraft>(() => createManualScheduleDraft(shiftDurations, shiftStartTime, scheduleMode));
  useEffect(() => { onDraftChange?.(draft); }, [draft, onDraftChange]);
  useEffect(() => {
    const request = manualProductChangeRequest;
    if (!request) return;
    const expectedTarget = initialPosterDocument ? "poster" : "personal";
    if (request.target !== expectedTarget) return;
    if (
      expectedTarget === "poster"
      && request.posterEpoch !== undefined
      && posterWorkingEpoch !== undefined
      && posterWorkingEpoch !== null
      && request.posterEpoch !== posterWorkingEpoch
    ) {
      return;
    }
    setDraft((current) => setManualRoomProduct(current, layout, request.shiftIndex, request.roomId, request.product));
    onManualProductChangeRequestConsumed?.(request.token);
  }, [initialPosterDocument, layout, manualProductChangeRequest, onManualProductChangeRequestConsumed, posterWorkingEpoch]);
  const [posterSettings, setPosterSettings] = useState<SchedulePosterDocument | null>(initialPosterDocument ?? null);
  const posterInitialization = useRef<Promise<void> | null>(null);
  const [posterLoadError, setPosterLoadError] = useState("");
  const [view, setView] = useState("edit");
  const [posterVisited, setPosterVisited] = useState(Boolean(initialPosterDocument));
  const [evaluatedKey, setEvaluatedKey] = useState("");
  const [calculationError, setCalculationError] = useState("");
  const [calculationAuthRequired, setCalculationAuthRequired] = useState(false);
  const [isOffline, setIsOffline] = useState(() => (typeof navigator !== "undefined" ? navigator.onLine === false : false));
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);
  useEffect(() => {
    if (authenticated) setCalculationAuthRequired(false);
  }, [authenticated]);
  const assignedNamesKey = JSON.stringify([...new Set(draft.shifts.flatMap(shift => Object.values(shift.rooms).flatMap(room => room.operators).concat(shift.fiammettaTarget)).filter(Boolean))]);
  const operbox = useMemo(() => {
    const entries = new Map((sourceOperbox ?? []).map(operator => [operator.name, operator]));
    const names = new Set<string>(JSON.parse(assignedNamesKey));
    if (draft.fiammettaEnabled) names.add("菲亚梅塔");
    for (const name of names) {
      if (!name || entries.get(name)?.own) continue;
      const operator = posterSettings?.operators.find(entry => entry.name === name && entry.own)
        ?? defaultPosterOperator(name);
      if (operator) entries.set(name, { ...operator, own: true });
    }
    return [...entries.values()];
  }, [sourceOperbox, assignedNamesKey, draft.fiammettaEnabled, posterSettings]);
  const [moodCycles, setMoodCycles] = useState(1);
  const [replayState, setReplayState] = useState<{ replay: boolean; shift: number | null }>({ replay: false, shift: null });
  const [multiCycleNotice, setMultiCycleNotice] = useState<string | null>(null);
  const [selectedDormLockCycle, setSelectedDormLockCycle] = useState<number | null>(null);
  const [mowerExportCycle, setMowerExportCycle] = useState(0);
  const activeEfficiencyMode: "native" | "manual" = posterSettings?.efficiencyMode
    ?? (suppliedResult?.mode === "efficiency" ? "manual" : "native");
  const evaluationMode = activeEfficiencyMode === "manual" ? "efficiency" : "schedule";
  const effectiveCycles = Math.max(moodCycles, inferCycleCountFromDormLocks(draft.dormLocks));
  const activeDormLockCycle = selectedDormLockCycle !== null && selectedDormLockCycle < effectiveCycles ? selectedDormLockCycle : null;
  const activeMowerExportCycle = mowerExportCycle < effectiveCycles ? mowerExportCycle : 0;
  const evaluationKey = buildManualEvaluationKey({
    layout,
    draft,
    operbox,
    mode: evaluationMode,
    ...(effectiveCycles > 1 ? { cycles: effectiveCycles } : {}),
  });
  /** 算过一次之后，输入又被改动（或当前结果不属于当前排班）：结果仍在手里，但已不对应当前排班。 */
  const resultOutdated = isManualResultOutdated(suppliedResult, evaluatedKey, evaluationKey);
  // 过期时保留上一份结果，避免房间行在「有效率」和「等待排班」之间来回跳；由页面顶部提示告知需重算。
  const result = suppliedResult;
  /** 未支持的贸易特殊订单与其余后端警告。 */
  const unsupportedSpecialTradeNotices = useMemo(
    () => (result?.warnings ?? []).filter((warning) => warning.code === "unsupported-special-trade"),
    [result],
  );
  const generalEvaluationWarnings = useMemo(
    () => (result?.warnings ?? []).filter((warning) => warning.code !== "unsupported-special-trade"),
    [result],
  );
  const posterDocument = useMemo(() => {
    if (!posterSettings) return null;
    const dormHangers = new Set(posterSettings.presentation.dormHangerOperators);
    const merged = operbox.map((entry) => {
      if (!dormHangers.has(entry.name) || entry.own) return entry;
      const op = posterSettings.operators.find(candidate => candidate.name === entry.name && candidate.own) ?? defaultPosterOperator(entry.name);
      return op ? { ...op, own: true } : entry;
    });
    const operators = posterOperators({ ...posterSettings, draft, operators: merged }, initialPosterDocument ? posterSettings.operators : []);
    const meta = /^\d{3} [一二两三四1234]班轮换$/.test(posterSettings.meta.title)
      ? { ...posterSettings.meta, title: `${layout.template} ${draft.shifts.length}班轮换` }
      : posterSettings.meta;
    return { ...posterSettings, layout, draft, operators, meta };
  }, [layout, draft, operbox, posterSettings, initialPosterDocument]);
  useEffect(() => {
    if (!initialPosterDocument || !posterDocument) return;
    onPosterWorkingDocumentChange?.(posterDocument);
  }, [initialPosterDocument, onPosterWorkingDocumentChange, posterDocument]);

  const ensurePosterReady = useCallback(async () => {
    setPosterVisited(true);
    if (posterSettings) return;
    if (!posterInitialization.current) {
      setPosterLoadError("");
      posterInitialization.current = (async () => {
        const { createPosterDocument, readPosterFile } = await import("@/schedule-poster-document");
        let saved: SchedulePosterDocument | null = null;
        if (persistDraft) {
          try {
            const value = window.localStorage.getItem(POSTER_STORAGE_KEY);
            if (value) saved = readPosterFile(value);
          } catch { /* Poster metadata must not prevent manual draft restoration. */ }
        }
        setPosterSettings(current => current ?? saved ?? createPosterDocument(layout, draft, sourceOperbox ?? []));
      })().catch(error => {
        setPosterLoadError(error instanceof Error ? error.message : String(error));
      }).finally(() => { posterInitialization.current = null; });
    }
    await posterInitialization.current;
  }, [draft, layout, persistDraft, posterSettings, sourceOperbox]);

  useEffect(() => {
    if (initialPosterDocument) {
      setPosterSettings(initialPosterDocument);
      setView("poster");
      setPosterVisited(true);
    } else if (new URLSearchParams(window.location.search).get("tab") === "poster") {
      setView("poster");
      setPosterVisited(true);
    }
  }, [initialPosterDocument]);
  useEffect(() => {
    if (view === "poster") void ensurePosterReady();
  }, [ensurePosterReady, view]);
  const [moodRevision, setMoodRevision] = useState(0);
  const [moodSettingsOpen, setMoodSettingsOpen] = useState(false);
  const [restored, setRestored] = useState(false);
  const [hasLocalDraft, setHasLocalDraft] = useState(false);
  const [legacyDraftPendingAction, setLegacyDraftPendingAction] = useState(false);
  const [picker, setPicker] = useState<PickerTarget | null>(null);
  const [dormBatchOpen, setDormBatchOpen] = useState(false);
  const isMobile = useIsMobile();
  const dormPickerPageSize = isMobile ? 12 : MANUAL_PICKER_PAGE_SIZE;
  const [dormBatchSelection, setDormBatchSelection] = useState<string[]>([]);
  const [dormRestOnly, setDormRestOnly] = useState(false);
  const [pickerQuery, setPickerQuery] = useState("");
  const [maaImportPreview, setMaaImportPreview] = useState<MaaImportPreview | null>(null);
  const [maaImportError, setMaaImportError] = useState<string | null>(null);
  const [exportLossyNotes, setExportLossyNotes] = useState<string[]>([]);
  const [exportingSchedule, setExportingSchedule] = useState(false);
  const [mowerExportOpen, setMowerExportOpen] = useState(false);
  const [pickerRoomFilter, setPickerRoomFilter] = useState<BuildingRoomPrefix | null>(null);
  const [pickerSkillTag, setPickerSkillTag] = useState<string | null>(null);
  const [pickerRarity, setPickerRarity] = useState<number | null>(null);
  const [pickerPage, setPickerPage] = useState(1);
  const [pendingMove, setPendingMove] = useState<PendingMove | null>(null);
  const [clearShiftConfirmationOpen, setClearShiftConfirmationOpen] = useState(false);
  const mobileToolsRef = useRef<HTMLDetailsElement>(null);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [scheduleQuery, setScheduleQuery] = useState("");
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchToggleRef = useRef<HTMLButtonElement>(null);
  const [pickerScrolling, setPickerScrolling] = useState(false);
  const [sortRoomId, setSortRoomId] = useState<string | null>(null);
  const [sortSelection, setSortSelection] = useState<{ roomId: string; slotIndex: number } | null>(null);
  const [dronePickerOpen, setDronePickerOpen] = useState(false);
  const pickerScrollTimer = useRef<number | null>(null);
  const maaImportReturnFocus = useRef<HTMLElement | null>(null);
  const pickerScrollContainerRef = useRef<HTMLDivElement>(null);
  const pickerResultsRef = useRef<HTMLDivElement>(null);

  useEffect(() => () => {
    if (pickerScrollTimer.current !== null) window.clearTimeout(pickerScrollTimer.current);
  }, []);

  const ownedOperators = useMemo(() => (
    (operbox ?? []).filter((entry) => entry.own).sort((left, right) => left.name.localeCompare(right.name, "zh-CN"))
  ), [operbox]);
  const canPersistDraft = persistDraft && !legacyDraftPendingAction && (ownedOperators.length > 0 || Boolean(draft.importContext) || hasLocalDraft);
  const externalNames = ownedOperators.filter(operator => !sourceOperbox?.some(source => source.name === operator.name && source.own)).map(operator => operator.name);
  const ownedFingerprint = ownedOperators.map((operator) => operator.name).join("\0");
  const eliteByOperator = useMemo(() => new Map(
    ownedOperators.map((operator) => [operator.name, operator.elite]),
  ), [ownedOperators]);
  const levelByOperator = useMemo(() => new Map(
    ownedOperators.map((operator) => [operator.name, operator.level]),
  ), [ownedOperators]);

  useEffect(() => {
    if (restored || !restorationReady) return;
    try {
      const storageState = !initialDraft && persistDraft ? inspectManualScheduleStorage(window.localStorage) : null;
      const legacyIncompatible = storageState?.kind === "legacy_incompatible";
      const saved = initialDraft ?? (storageState?.kind === "valid" ? storageState.draft : null);
      const cachedEvaluation = persistDraft ? loadManualEvaluationCache(window.localStorage) : null;
      if (!ownedOperators.length && !initialPosterDocument && !saved && !cachedEvaluation && !legacyIncompatible) return;
      if (legacyIncompatible) {
        setLegacyDraftPendingAction(true);
      }
      if (saved) {
        setHasLocalDraft(true);
        const reconciled = reconcileManualScheduleDraft(
          saved,
          layout,
          sourceOperbox ? operbox : null,
          Boolean(saved.importContext),
        );
        if (persistDraft) {
          try {
            const restoredMood = readSettings(
              window.localStorage.getItem(MOOD_STORAGE_KEY),
              JSON.stringify(reconciled.shifts.map((shift) => shift.rooms)),
            );
            setMoodCycles(restoredMood.cycles);
          } catch {
            // Keep default moodCycles if mood settings cannot be parsed.
          }
        }
        setDraft(reconciled);
        onShiftDurationsChange(reconciled.shifts.map((shift) => shift.durationHours));
        onShiftStartTimeChange(reconciled.startTime || DEFAULT_MANUAL_SHIFT_START_TIME);
        onScheduleModeChange(reconciled.scheduleMode);
        onFiammettaEnabledChange(reconciled.fiammettaEnabled);
      }
      if (cachedEvaluation) {
        onRestoreEvaluation(cachedEvaluation);
        if (cachedEvaluation.evaluationKey) setEvaluatedKey(cachedEvaluation.evaluationKey);
      }
    } catch {
      setStorageWarning(languageEffectRef.current.intl("components_pages_ManualSchedulePage.theManualDraftCouldNotBeRestored"));
    }
    if (initialDraft) onInitialDraftConsumed();
    setRestored(true);
  }, [initialDraft, initialPosterDocument, layout, onFiammettaEnabledChange, onInitialDraftConsumed, onRestoreEvaluation, onScheduleModeChange, onShiftDurationsChange, onShiftStartTimeChange, operbox, ownedOperators, persistDraft, restored, restorationReady, sourceOperbox]);

  useEffect(() => {
    if (!restored) return;
    setDraft((current) => current.fiammettaEnabled === fiammettaEnabled
      ? current
      : { ...current, fiammettaEnabled });
  }, [fiammettaEnabled, restored]);

  useEffect(() => {
    if (!restored) return;
    setDraft((current) => current.scheduleMode === scheduleMode ? current : { ...current, scheduleMode });
  }, [restored, scheduleMode]);

  useEffect(() => {
    if (!restored) return;
    setDraft((current) => reconcileManualScheduleDraft(
      resizeManualScheduleDraft(current, shiftDurations, current.startTime === "" && shiftStartTime === DEFAULT_MANUAL_SHIFT_START_TIME ? "" : shiftStartTime),
      layout,
      sourceOperbox ? operbox : null,
      Boolean(current.importContext),
    ));
  }, [layout, operbox, ownedFingerprint, restored, shiftDurations, shiftStartTime, sourceOperbox]);

  useEffect(() => {
    if (!restored || !canPersistDraft) return;
    try {
      persistManualScheduleDraft(window.localStorage, draft);
      setStorageWarning(null);
    } catch {
      setStorageWarning(languageEffectRef.current.intl("components_pages_ManualSchedulePage.changesRemainAvailableForThisVisitButCouldNot"));
    }
  }, [canPersistDraft, draft, restored]);

  useEffect(() => {
    if (!restored || !posterDocument) return;
    if (initialPosterDocument) {
      try {
        const code = new URLSearchParams(window.location.search).get("code");
        window.sessionStorage.setItem(POSTER_WORKING_COPY_KEY, JSON.stringify({ code, document: posterDocument }));
      } catch { /* ignore sessionStorage errors */ }
    }
    if (!persistDraft) return;
    try { window.localStorage.setItem(POSTER_STORAGE_KEY, JSON.stringify(posterDocument)); }
    catch { /* The user can still download the editable document. */ }
  }, [initialPosterDocument, persistDraft, restored, posterDocument]);
  const activeShift = Math.min(draft.activeShift, Math.max(0, draft.shifts.length - 1));
  const shiftRanges = manualShiftTimeRanges(draft.startTime, draft.shifts.map((shift) => shift.durationHours));
  const maaDraft = useMemo(() => ({
    ...draft,
    startTime: draft.startTime === "" && shiftStartTime === DEFAULT_MANUAL_SHIFT_START_TIME ? "" : shiftStartTime,
  }), [draft, shiftStartTime]);
  /** 模拟模式下不显示产物控件，但仍要传一份（空表），保证 roomProducts 始终有值。 */
  const activeRoomProductsForBoard = useMemo(() => new Map<string, import("@riic/arknights-domain/types").RoomProduct>(), []);
  const activeRoomProducts = useMemo(() => new Map(
    layout.rooms
      .filter((room) => room.kind === "trade_post" || room.kind === "factory")
      .flatMap((room) => {
        const product = draft.shifts[activeShift]?.rooms[room.id]?.product
          ?? room.product;
        return product ? [[room.id, product] as const] : [];
      }),
  ), [activeShift, draft.shifts, layout.rooms]);
  const activeEvaluationShift = result?.schedule.shifts[activeShift];
  const dormRooms = useMemo(() => layout.rooms.filter((room) => room.kind === "dormitory"), [layout.rooms]);
  const activeDormSlotLocks = useMemo(
    () => dormSlotLocksAt(draft, activeShift, activeDormLockCycle ?? 0),
    [activeDormLockCycle, activeShift, draft],
  );
  const activeSchedule = useMemo(
    () => scheduledShiftWithDormLocks(draft, activeShift),
    [activeShift, draft],
  );
  const activeDormOperators = useMemo(() => {
    const seen = new Set<string>();
    const names: string[] = [];
    const shift = draft.shifts[activeShift];
    if (!shift) return names;
    for (const room of dormRooms) {
      for (const name of shift.rooms[room.id]?.operators ?? []) {
        if (name && !seen.has(name)) {
          seen.add(name);
          names.push(name);
        }
      }
    }
    return names;
  }, [activeShift, dormRooms, draft.shifts]);
  const lockedDormOperators = useMemo(() => {
    const locked = new Set<string>();
    for (const lock of activeDormSlotLocks) {
      if (lock.operator) locked.add(lock.operator);
    }
    for (const operator of activeDormOperators) {
      if (isDormOperatorLocked(draft, activeShift, operator, activeDormLockCycle ?? 0)) {
        locked.add(operator);
      }
    }
    return locked;
  }, [activeDormLockCycle, activeDormOperators, activeDormSlotLocks, activeShift, draft]);
  const dormBatchCapacity = useMemo(() => {
    const shift = draft.shifts[activeShift];
    let total = 0;
    for (const room of dormRooms) {
      const capacity = manualRoomCapacity(room);
      const operators = shift?.rooms[room.id]?.operators ?? [];
      for (let index = 0; index < capacity; index++) {
        const slotLocked = activeDormSlotLocks.some((lock) => lock.roomId === room.id && lock.slotIndex === index);
        const operator = operators[index];
        const operatorLocked = Boolean(operator && isDormOperatorLocked(draft, activeShift, operator, activeDormLockCycle ?? 0));
        if (!slotLocked && !operatorLocked) total += 1;
      }
    }
    return total;
  }, [activeDormLockCycle, activeDormSlotLocks, activeShift, dormRooms, draft]);
  const rows = useMemo(
    () => addOperatorPresentations(buildManualEditorRows({
      layout,
      draft,
      activeShift,
      activeEvaluationShift,
      activeDormLockCycle: activeDormLockCycle ?? 0,
    })),
    [activeDormLockCycle, activeEvaluationShift, activeShift, draft, layout],
  );
  useEffect(() => {
    if (!restored) return;
    onAgentContextChange?.(buildManualScheduleContext({ layout, draft, activeShift, rows, result }));
  }, [activeShift, draft, layout, onAgentContextChange, result, restored, rows]);
  const selectedRoom = picker?.kind === "slot" ? rows.find((row) => row.roomId === picker.roomId) : undefined;
  const selectedAssignment = picker?.kind === "slot" ? draft.shifts[activeShift]?.rooms[picker.roomId] : undefined;
  const selectedOperator = picker?.kind === "slot"
    ? selectedAssignment?.operators[picker.slotIndex] ?? null
    : picker?.kind === "poster-hanger" ? posterSettings?.presentation.dormHangerOperators[picker.shift] ?? null : null;
  const filteredOperators = useMemo(() => {
    const candidates = picker?.kind === "fiammetta"
      ? ownedOperators.filter((operator) => operator.name !== "菲亚梅塔")
      : picker?.kind === "slot"
        ? ownedOperators.filter((operator) => !lockedDormOperators.has(operator.name))
        : ownedOperators;
    const filterableOwnedOperators = candidates.map((operator) => {
      const catalog = OPERATOR_CATALOG_BY_ID.get(operator.id) ?? OPERATOR_CATALOG_BY_NAME.get(operator.name);
      return {
        box: operator,
        name: operator.name,
        order: catalog?.order ?? 0,
        buildingSkills: catalog?.buildingSkills ?? [],
      };
    });
    return filterOperators(
      filterableOwnedOperators,
      pickerRoomFilter,
      pickerSkillTag,
      pickerQuery,
      (skillId) => BUILDING_SKILL_CATALOG[skillId],
      { translatedSkills: gameCatalog.buildingSkills },
    )
      .filter((operator) => pickerRarity === null || operator.box.rarity === pickerRarity)
      .map((operator) => operator.box);
  }, [lockedDormOperators, ownedOperators, picker?.kind, pickerQuery, pickerRarity, pickerRoomFilter, pickerSkillTag, gameCatalog]);
  const previousShiftOperatorNames = useMemo(() => new Set(
    activeShift > 0
      ? Object.entries(draft.shifts[activeShift - 1]?.rooms ?? {})
        .filter(([roomId]) => layout.rooms.find((room) => room.id === roomId)?.kind !== "dormitory")
        .flatMap(([, room]) => room.operators.filter(Boolean))
      : [],
  ), [activeShift, draft.shifts, layout.rooms]);
  const currentShiftOperatorNames = useMemo(() => new Set(
    Object.entries(draft.shifts[activeShift]?.rooms ?? {})
      .filter(([roomId]) => layout.rooms.find((room) => room.id === roomId)?.kind !== "dormitory")
      .flatMap(([, room]) => room.operators.filter(Boolean)),
  ), [activeShift, draft.shifts, layout.rooms]);
  const dormFilteredOperators = useMemo(() => {
    const unlocked = filteredOperators.filter((operator) => !lockedDormOperators.has(operator.name));
    const candidates = dormRestOnly
      ? unlocked.filter((operator) => previousShiftOperatorNames.has(operator.name) && !currentShiftOperatorNames.has(operator.name))
      : unlocked;
    const selectionOrder = new Map(dormBatchSelection.map((name, index) => [name, index]));
    return [...candidates].sort((a, b) =>
      (selectionOrder.get(a.name) ?? Number.MAX_SAFE_INTEGER) - (selectionOrder.get(b.name) ?? Number.MAX_SAFE_INTEGER));
  }, [currentShiftOperatorNames, dormBatchSelection, dormRestOnly, filteredOperators, lockedDormOperators, previousShiftOperatorNames]);
  const pickerPageCount = Math.max(1, Math.ceil(filteredOperators.length / MANUAL_PICKER_PAGE_SIZE));
  const dormPickerPageCount = Math.max(1, Math.ceil(dormFilteredOperators.length / dormPickerPageSize));
  const dormPickerPage = Math.min(pickerPage, dormPickerPageCount);
  const visibleOperators = filteredOperators.slice(
    (pickerPage - 1) * MANUAL_PICKER_PAGE_SIZE,
    pickerPage * MANUAL_PICKER_PAGE_SIZE,
  );
  const dormVisibleOperators = dormFilteredOperators.slice(
    (dormPickerPage - 1) * dormPickerPageSize,
    dormPickerPage * dormPickerPageSize,
  );
  const emptyOperatorChoiceCount = MANUAL_PICKER_PAGE_SIZE - visibleOperators.length;
  const availableSkillTags = pickerRoomFilter ? ROOM_SKILL_TAGS[pickerRoomFilter] : [];
  const activeAssignmentRoomByOperator = useMemo(() => {
    const assignments = new Map<string, string>();
    for (const row of rows) {
      const room = activeSchedule?.rooms[row.roomId] ?? draft.shifts[activeShift]?.rooms[row.roomId];
      for (const name of room?.operators ?? []) {
        if (name) assignments.set(name, localizedRoomTitle(row.title, row.group, locale, gameCatalog));
      }
    }
    return assignments;
  }, [activeSchedule, activeShift, draft.shifts, gameCatalog, locale, rows]);
  const formatReadableDormLock = useCallback((lock: string) => {
    const parsed = parseDormLock(lock);
    if (!parsed) return lock;
    const operatorLabel = localizedOperatorName(parsed.operator, locale, gameCatalog);
    if (parsed.shiftIndex === null) {
      return `${intl("components_pages_ManualSchedulePage.dormLockAllShifts")} · ${operatorLabel}`;
    }
    if (parsed.cycle !== null && (effectiveCycles > 1 || parsed.cycle !== 0)) {
      return `${intl("components_pages_ManualSchedulePage.dormLockPosition", {
        cycle: parsed.cycle + 1,
        shift: parsed.shiftIndex + 1,
      })} · ${operatorLabel}`;
    }
    return `${intl("components_pages_ManualSchedulePage.dormLockShiftOnly", {
      shift: parsed.shiftIndex + 1,
    })} · ${operatorLabel}`;
  }, [effectiveCycles, gameCatalog, intl, locale]);
  const readableDraftDormLocks = useMemo(() => {
    const items = (draft.dormLocks ?? []).map(formatReadableDormLock);
    for (const slotLock of draft.dormSlotLocks ?? []) {
      if (slotLock.operator) continue;
      const room = rows.find((row) => row.roomId === slotLock.roomId);
      const roomTitle = room
        ? localizedRoomTitle(room.title, room.group, locale, gameCatalog)
        : slotLock.roomId;
      items.push(
        `${intl("components_pages_ManualSchedulePage.dormLockFromShift", { shift: slotLock.fromShift + 1 })} · ${intl("components_pages_ManualSchedulePage.dormSlotLockedEmpty", { room: roomTitle, slot: slotLock.slotIndex + 1 })}`,
      );
    }
    return items;
  }, [draft.dormLocks, draft.dormSlotLocks, formatReadableDormLock, gameCatalog, intl, locale, rows]);

  function setActiveShift(index: number) {
    setSortRoomId(null);
    setSortSelection(null);
    setDraft((current) => ({ ...current, activeShift: index }));
  }

  function openSlotPicker(row: RoomRow, slotIndex: number) {
    if (row.unavailableSlotIndices?.includes(slotIndex) || row.lockedSlotIndices?.includes(slotIndex)) return;
    setPickerScrolling(false);
    setPickerQuery("");
    setPickerRoomFilter(ROOM_GROUP_TO_SKILL_PREFIX[row.group] ?? null);
    setPickerSkillTag(null);
    setPickerRarity(null);
    setPickerPage(1);
    setPicker({ kind: "slot", roomId: row.roomId, slotIndex });
  }

  function openDormBatchPicker() {
    const current = draft.shifts[activeShift];
    const selected: string[] = [];
    for (const room of dormRooms) {
      const capacity = manualRoomCapacity(room);
      const operators = current?.rooms[room.id]?.operators ?? [];
      for (let index = 0; index < capacity; index++) {
        const slotLocked = activeDormSlotLocks.some((lock) => lock.roomId === room.id && lock.slotIndex === index);
        const operator = operators[index];
        if (!operator || slotLocked || isDormOperatorLocked(draft, activeShift, operator, activeDormLockCycle ?? 0)) {
          continue;
        }
        selected.push(operator);
      }
    }
    setDormBatchSelection(selected);
    setPickerQuery("");
    setPickerRoomFilter(null);
    setPickerSkillTag(null);
    setPickerRarity(null);
    setPickerPage(1);
    setDormRestOnly(false);
    setDormBatchOpen(true);
  }

  function toggleDormBatchOperator(operator: string) {
    setDormBatchSelection((current) => current.includes(operator)
      ? current.filter((name) => name !== operator)
      : current.length >= dormBatchCapacity ? current : [...current, operator]);
  }

  function selectAllDormRestOperators() {
    if (!dormRestOnly) return;
    setDormBatchSelection(dormFilteredOperators.slice(0, dormBatchCapacity).map((operator) => operator.name));
    setPickerPage(1);
  }

  function applyDormBatch() {
    setDraft((current) => {
      const next = structuredClone(current);
      const shift = next.shifts[activeShift];
      if (!shift) return current;
      const slotLocks = dormSlotLocksAt(current, activeShift, activeDormLockCycle ?? 0);
      const selected = new Set(dormBatchSelection);
      const dormRoomIds = new Set(dormRooms.map((room) => room.id));
      for (const [roomId, room] of Object.entries(shift.rooms)) {
        let removed = false;
        room.operators = room.operators.map((operator, index) => {
          if (!operator || !selected.has(operator)) return operator;
          if (dormRoomIds.has(roomId)) {
            const slotLocked = slotLocks.some((lock) => lock.roomId === roomId && lock.slotIndex === index);
            if (slotLocked || isDormOperatorLocked(current, activeShift, operator, activeDormLockCycle ?? 0)) {
              return operator;
            }
          }
          removed = true;
          if (room.skillIndexes) room.skillIndexes[index] = null;
          return null;
        });
        if (removed) {
          delete room.implicitDefault;
          delete room.useGroups;
          delete room.maaGroupName;
          delete room.candidates;
          delete room.skip;
        }
      }
      let offset = 0;
      for (const room of dormRooms) {
        const capacity = manualRoomCapacity(room);
        const existingOperators = current.shifts[activeShift]?.rooms[room.id]?.operators ?? [];
        const nextOperators = Array.from({ length: capacity }, (_, index) => {
          const slotLock = slotLocks.find((lock) => lock.roomId === room.id && lock.slotIndex === index);
          if (slotLock) return slotLock.operator ?? null;
          const existing = existingOperators[index] ?? null;
          if (existing && isDormOperatorLocked(current, activeShift, existing, activeDormLockCycle ?? 0)) {
            return existing;
          }
          const candidate = dormBatchSelection[offset] ?? null;
          offset += 1;
          return candidate;
        });
        const nextRoom = {
          ...shift.rooms[room.id],
          operators: nextOperators,
          autofill: false,
        };
        delete nextRoom.implicitDefault;
        delete nextRoom.useGroups;
        delete nextRoom.maaGroupName;
        delete nextRoom.candidates;
        delete nextRoom.skip;
        delete nextRoom.autofillSlots;
        delete nextRoom.skillIndexes;
        shift.rooms[room.id] = nextRoom;
      }
      return withPrunedDormLocks(next, layout);
    });
    setDormBatchOpen(false);
  }

  function toggleShiftDormLock(operator: string, cycle?: number) {
    setDraft((current) => toggleDormOperatorLock(
      current,
      layout,
      activeShift,
      operator,
      cycle,
      effectiveCycles,
    ));
  }

  function toggleSortMode(row: RoomRow) {
    setSortRoomId((current) => current === row.roomId ? null : row.roomId);
    setSortSelection(null);
  }

  function handleSortSlotClick(row: RoomRow, slotIndex: number) {
    if (row.roomId !== sortRoomId) return;
    const operator = row.operatorSlots[slotIndex]?.name;
    if (!operator) return;
    if (!sortSelection) {
      setSortSelection({ roomId: row.roomId, slotIndex });
      return;
    }
    if (sortSelection.roomId !== row.roomId) {
      setSortSelection({ roomId: row.roomId, slotIndex });
      return;
    }
    setDraft((current) => swapManualOperators(
      current,
      layout,
      activeShift,
      row.roomId,
      sortSelection.slotIndex,
      slotIndex,
    ));
    setSortSelection(null);
  }

  function handleSlotClick(row: RoomRow, slotIndex: number) {
    if (allowReplacementOperatorSort && sortRoomId === row.roomId && !row.lockedSlotIndices?.includes(slotIndex)) {
      handleSortSlotClick(row, slotIndex);
      return;
    }
    openSlotPicker(row, slotIndex);
  }

  function openFiammettaPicker() {
    setPickerScrolling(false);
    setPickerQuery("");
    setPickerRoomFilter(null);
    setPickerSkillTag(null);
    setPickerRarity(null);
    setPickerPage(1);
    setPicker({ kind: "fiammetta" });
  }

  function changePickerRoomFilter(next: BuildingRoomPrefix | null) {
    setPickerRoomFilter(next);
    setPickerSkillTag(null);
    setPickerPage(1);
  }

  function changePickerSkillTag(next: string | null) {
    setPickerSkillTag(next);
    setPickerPage(1);
  }

  function changePickerPage(next: number) {
    setPickerPage(next);
    window.requestAnimationFrame(() => {
      const container = pickerScrollContainerRef.current;
      const results = pickerResultsRef.current;
      if (!container || !results) return;
      const top = container.scrollTop + results.getBoundingClientRect().top - container.getBoundingClientRect().top;
      container.scrollTo({
        top,
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      });
    });
  }

  function handlePickerScroll() {
    setPickerScrolling(true);
    if (pickerScrollTimer.current !== null) window.clearTimeout(pickerScrollTimer.current);
    pickerScrollTimer.current = window.setTimeout(() => {
      pickerScrollTimer.current = null;
      setPickerScrolling(false);
    }, 150);
  }

  function chooseOperator(operator: string | null) {
    if (!picker) return;
    if (picker.kind === "poster-hanger") {
      const shift = picker.shift;
      const selected = operator ? ownedOperators.find(entry => entry.name === operator) : undefined;
      setPosterSettings(current => {
        if (!current) return current;
        const dormHangerOperators = Array.from({ length: current.draft.shifts.length }, (_, index) => current.presentation.dormHangerOperators[index] ?? null);
        dormHangerOperators[shift] = operator;
        const operators = selected
          ? [...current.operators.filter(entry => entry.name !== selected.name), selected]
          : current.operators;
        return { ...current, operators, presentation: { ...current.presentation, dormHangerOperators } };
      });
      setPicker(null);
      return;
    }
    if (picker.kind === "fiammetta") {
      if (operator === "菲亚梅塔") return;
      setDraft((current) => {
        const next = structuredClone(current);
        if (next.shifts[activeShift]) next.shifts[activeShift]!.fiammettaTarget = operator;
        return next;
      });
      setPicker(null);
      return;
    }
    const isPosterDormSlot = picker.posterDormSlot !== undefined;
    const legacyHanger = posterSettings?.presentation.dormHangerOperators[activeShift] ?? null;
    const result = isPosterDormSlot
      ? assignPosterDormOperator({
          layout,
          draft,
          shiftIndex: activeShift,
          posterSlot: picker.posterDormSlot!,
          operator,
          legacyHanger,
        })
      : assignManualOperator({
          draft,
          layout,
          shiftIndex: activeShift,
          roomId: picker.roomId,
          slotIndex: picker.slotIndex,
          operator,
        });
    if (result.conflict && operator) {
      setPendingMove({ operator, target: picker, conflict: result.conflict });
      setPicker(null);
      return;
    }
    setDraft(result.draft);
    if (isPosterDormSlot && legacyHanger) {
      setPosterSettings((current) => {
        if (!current?.presentation.dormHangerOperators[activeShift]) return current;
        const dormHangerOperators = [...current.presentation.dormHangerOperators];
        dormHangerOperators[activeShift] = null;
        return { ...current, presentation: { ...current.presentation, dormHangerOperators } };
      });
    }
    setPicker(null);
  }

  function confirmMove() {
    if (!pendingMove) return;
    const isPosterDormSlot = pendingMove.target.posterDormSlot !== undefined;
    const legacyHanger = posterSettings?.presentation.dormHangerOperators[activeShift] ?? null;
    setDraft((current) => (
      isPosterDormSlot
        ? assignPosterDormOperator({
            layout,
            draft: current,
            shiftIndex: activeShift,
            posterSlot: pendingMove.target.posterDormSlot!,
            operator: pendingMove.operator,
            legacyHanger,
            moveExisting: true,
          })
        : assignManualOperator({
            draft: current,
            layout,
            shiftIndex: activeShift,
            roomId: pendingMove.target.roomId,
            slotIndex: pendingMove.target.slotIndex,
            operator: pendingMove.operator,
            moveExisting: true,
          })
    ).draft);
    if (isPosterDormSlot && legacyHanger) {
      setPosterSettings((current) => {
        if (!current?.presentation.dormHangerOperators[activeShift]) return current;
        const dormHangerOperators = [...current.presentation.dormHangerOperators];
        dormHangerOperators[activeShift] = null;
        return { ...current, presentation: { ...current.presentation, dormHangerOperators } };
      });
    }
    setPendingMove(null);
  }

  function clearRoom(row: RoomRow) {
    setDraft((current) => clearManualRoom(current, layout, activeShift, row.roomId));
    if (picker?.kind === "slot" && picker.roomId === row.roomId) setPicker(null);
  }

  function clearCurrentShift() {
    setDraft((current) => clearManualShift(current, layout, activeShift));
    setPicker(null);
    setClearShiftConfirmationOpen(false);
  }

  function restPreviousShift() {
    if (activeShift <= 0) return;
    setDraft((current) => restPreviousShiftOperators(current, layout, activeShift));
    setPicker(null);
  }

  function setDormAutofill(row: RoomRow, enabled: boolean) {
    setDraft((current) => setManualDormAutofill(
      current,
      layout,
      activeShift,
      row.roomId,
      enabled,
    ));
  }

  function setRoomSkillEfficiency(row: RoomRow, value: number | null) {
    setDraft((current) => setManualRoomSkillEfficiency(current, layout, activeShift, row.roomId, value));
  }

  function setRoomProduct(roomId: string, product: import("@riic/arknights-domain/types").RoomProduct) {
    setDraft((current) => setManualRoomProduct(current, layout, activeShift, roomId, product));
  }

  function handleFactoryRecipeChange(roomId: string, recipe: FactoryRecipe) {
    setRoomProduct(roomId, { factory: { recipe } });
  }

  function handleTradeOrderChange(roomId: string, order: TradeOrder) {
    setRoomProduct(roomId, { trade: { order } });
  }

  function toggleDroneTarget(row: RoomRow) {
    setDraft((current) => setManualDroneTarget(
      current,
      layout,
      activeShift,
      current.shifts[activeShift]?.droneTargetRoomId === row.roomId ? null : row.roomId,
    ));
  }

  function isOfflineScheduleError(error: unknown): boolean {
    return isOffline
      || (typeof navigator !== "undefined" && navigator.onLine === false)
      || (error instanceof ApiClientError && error.isNetworkError === true)
      || (!(error instanceof ApiClientError) && error instanceof TypeError);
  }

  function confirmClearLegacyDraft() {
    try {
      if (persistDraft) window.localStorage.removeItem(MANUAL_SCHEDULE_STORAGE_KEY);
    } catch { /* ignore storage errors */ }
    setLegacyDraftPendingAction(false);
    setHasLocalDraft(false);
    setEvaluatedKey("");
    setDraft(createManualScheduleDraft(shiftDurations, shiftStartTime, scheduleMode));
  }

  async function exportMaa() {
    if (exportingSchedule) return;
    if (isOffline || (typeof navigator !== "undefined" && navigator.onLine === false)) {
      setMultiCycleNotice(null);
      setMaaImportError(intl("components_pages_ManualSchedulePage.offlineExportFailed"));
      return;
    }
    setExportingSchedule(true);
    try {
      const response = await exportSchedule(buildManualExportRequest({
        result,
        resultOutdated,
        draft: maaDraft,
        layout,
        targetFormat: "maa",
        ...(effectiveCycles > 1 ? { cycles: effectiveCycles } : {}),
        options: {
          ...(generateMaaPresetQueues ? { generate_preset_queues: true } : {}),
          strict_operator_order: strictMaaOperatorOrder,
          allow_replacement_sort: allowReplacementOperatorSort,
        },
      }));
      if (response.maa_documents_by_cycle && response.maa_documents_by_cycle.length > 1) {
        const cycleDocs = response.maa_documents_by_cycle;
        setMultiCycleNotice(intl("components_pages_ManualSchedulePage.multiCycleMaaExportNotice", { count: cycleDocs.length }));
        for (let index = 0; index < cycleDocs.length; index += 1) {
          if (index > 0) await new Promise((resolve) => window.setTimeout(resolve, 120));
          downloadJson(`arknights-infra-schedule-maa-cycle-${index + 1}.json`, cycleDocs[index]!);
        }
      } else if (response.maa_document) {
        setMultiCycleNotice(null);
        downloadJson("arknights-infra-schedule-maa.json", response.maa_document);
      } else {
        throw new Error(intl("components_pages_ManualSchedulePage.maaExportFailed"));
      }
      setExportLossyNotes(response.lossy_notes ?? []);
      setMaaImportError(null);
    } catch (error) {
      setMultiCycleNotice(null);
      setMaaImportError(
        isOfflineScheduleError(error)
          ? intl("components_pages_ManualSchedulePage.offlineExportFailed")
          : error instanceof Error && error.message.trim().length > 0
            ? error.message
            : intl("components_pages_ManualSchedulePage.maaExportFailed"),
      );
    } finally {
      setExportingSchedule(false);
    }
  }

  async function exportMower() {
    if (exportingSchedule) return;
    if (isOffline || (typeof navigator !== "undefined" && navigator.onLine === false)) {
      setMultiCycleNotice(null);
      setMaaImportError(intl("components_pages_ManualSchedulePage.offlineExportFailed"));
      setMowerExportOpen(false);
      return;
    }
    setExportingSchedule(true);
    try {
      const response = await exportSchedule(buildManualExportRequest({
        result,
        resultOutdated,
        draft: maaDraft,
        layout,
        targetFormat: "mower",
        activeShift,
        ...(effectiveCycles > 1 ? { cycles: effectiveCycles, exportCycle: activeMowerExportCycle } : {}),
        options: {
          strict_operator_order: strictMaaOperatorOrder,
          allow_replacement_sort: allowReplacementOperatorSort,
        },
      }));
      if (!response.mower_document) {
        throw new Error(intl("components_pages_ManualSchedulePage.mowerExportFailed"));
      }
      setMultiCycleNotice(null);
      downloadJson("plan.json", response.mower_document);
      setExportLossyNotes(response.lossy_notes ?? []);
      setMaaImportError(null);
    } catch (error) {
      setMultiCycleNotice(null);
      setMaaImportError(
        isOfflineScheduleError(error)
          ? intl("components_pages_ManualSchedulePage.offlineExportFailed")
          : error instanceof Error && error.message.trim().length > 0
            ? error.message
            : intl("components_pages_ManualSchedulePage.mowerExportFailed"),
      );
    } finally {
      setExportingSchedule(false);
      setMowerExportOpen(false);
    }
  }

  function updatePoster(next: SchedulePosterDocument) {
    if (posterSettings && next.efficiencyMode !== posterSettings.efficiencyMode) {
      evalSeqRef.current += 1;
      setCalculationError("");
      setCalculationAuthRequired(false);
      onPosterEfficiencyModeChange?.(next.efficiencyMode);
    }
    setPosterSettings(next);
    if (initialPosterDocument) onPosterWorkingDocumentChange?.(next);
    setDraft(next.draft);
    if (JSON.stringify(next.draft.shifts.map(shift => shift.durationHours)) !== JSON.stringify(shiftDurations)) onShiftDurationsChange(next.draft.shifts.map(shift => shift.durationHours));
    const nextStartTime = next.draft.startTime || DEFAULT_MANUAL_SHIFT_START_TIME;
    if (nextStartTime !== shiftStartTime) onShiftStartTimeChange(nextStartTime);
    if (next.draft.scheduleMode !== scheduleMode) onScheduleModeChange(next.draft.scheduleMode);
    if (next.draft.fiammettaEnabled !== fiammettaEnabled) onFiammettaEnabledChange(next.draft.fiammettaEnabled);
  }
  function importPoster(next: SchedulePosterDocument) {
    if (onImportPoster) { onImportPoster(next); return; }
    onPosterDocumentReplacing?.();
    const operators = posterOperators(next);
    const seenNames = new Set(operators.map((entry) => entry.name));
    const docOperatorByName = new Map(next.operators.map((entry) => [entry.name, entry]));
    const fiammettaTargets = next.draft.shifts
      .map((shift) => shift.fiammettaTarget)
      .filter((name): name is string => Boolean(name));
    for (const target of fiammettaTargets) {
      if (seenNames.has(target)) continue;
      const docEntry = docOperatorByName.get(target);
      const resolved = docEntry && docEntry.own ? structuredClone(docEntry) : defaultPosterOperator(target);
      if (resolved) {
        operators.push({ ...resolved, own: true });
        seenNames.add(target);
      }
    }
    const nextDraft: ManualScheduleDraft = {
      ...next.draft,
      externalOperatorNames: [...new Set([
        ...next.draft.externalOperatorNames,
        ...fiammettaTargets,
      ])],
    };
    onPosterWorkingBoxChange?.(operators);
    onImportedLayoutChange(next.layout);
    updatePoster({ ...next, draft: nextDraft, operators });
  }
  function selectPosterSlot(target: PosterTarget) {
    const slotIndex = target.slot ?? 0;
    if (dormSlotLocksAt(draft, target.shift).some(lock => lock.roomId === target.roomId && lock.slotIndex === slotIndex)) return;
    setPickerQuery(""); setPickerRoomFilter(null); setPickerSkillTag(null); setPickerRarity(null); setPickerPage(1);
    if (target.presentationOnly === "dorm-hanger") {
      setPicker({ kind: "poster-hanger", shift: target.shift });
      return;
    }
    setActiveShift(target.shift);
    setPicker({
      kind: "slot",
      roomId: target.roomId,
      slotIndex,
      ...(target.posterDormSlot !== undefined ? { posterDormSlot: target.posterDormSlot } : {}),
    });
  }
  const calculationAuthPending = Boolean(authPending || authenticated === undefined);
  const evalSeqRef = useRef(0);
  const baseDraftInputKey = canonicalJsonStringify([layout, { ...draft, activeShift: 0 }, operbox]);
  const latestBaseDraftInputKeyRef = useRef(baseDraftInputKey);
  const draftInputKey = canonicalJsonStringify([layout, { ...draft, activeShift: 0 }, operbox, activeEfficiencyMode]);
  const latestDraftInputKeyRef = useRef(draftInputKey);
  useEffect(() => {
    latestBaseDraftInputKeyRef.current = baseDraftInputKey;
    latestDraftInputKeyRef.current = draftInputKey;
  }, [baseDraftInputKey, draftInputKey]);

  async function calculateSchedule(mode: "native" | "manual") {
    if (evaluationPending) return;
    setCalculationError("");
    setCalculationAuthRequired(false);
    if (calculationAuthPending) {
      setCalculationError(intl("components_pages_ManualSchedulePage.authPendingForManualCalculation"));
      return;
    }
    if (authenticated === false) {
      setCalculationAuthRequired(true);
      setCalculationError(intl("components_pages_ManualSchedulePage.signInRequiredForManualCalculation"));
      return;
    }
    const offlineNow = isOffline || (typeof navigator !== "undefined" && navigator.onLine === false);
    if (offlineNow) {
      setCalculationError(intl("components_pages_ManualSchedulePage.offlineRequiredForManualCalculation"));
      return;
    }
    const seq = ++evalSeqRef.current;
    const startBaseInputKey = latestBaseDraftInputKeyRef.current;
    // posterSettings 为空时（海报尚未初始化）先把它建出来：否则 efficiencyMode 写不进去，
    // evaluationKey 末尾会一直停在 "native"，纸面模式算完的结果会被当作过期数据丢掉。
    if (!posterSettings) await ensurePosterReady();
    if (evalSeqRef.current !== seq || latestBaseDraftInputKeyRef.current !== startBaseInputKey) return;
    const targetInputKey = canonicalJsonStringify([layout, { ...draft, activeShift: 0 }, operbox, mode]);
    latestDraftInputKeyRef.current = targetInputKey;
    setPosterSettings(current => current ? { ...current, efficiencyMode: mode } : current);
    const nextEvaluationKey = buildManualEvaluationKey({
      layout,
      draft,
      operbox,
      mode: mode === "manual" ? "efficiency" : "schedule",
      ...(effectiveCycles > 1 ? { cycles: effectiveCycles } : {}),
    });
    try {
      const response = await (mode === "native" ? onEvaluate : onPaperEvaluate)({
        draft,
        layout,
        operbox,
        ...(effectiveCycles > 1 ? { cycles: effectiveCycles } : {}),
        evaluationKey: nextEvaluationKey,
        persistCache: persistDraft,
      });
      if (
        response !== undefined
        && evalSeqRef.current === seq
        && latestDraftInputKeyRef.current === targetInputKey
      ) {
        setEvaluatedKey(nextEvaluationKey);
      }
    } catch (error) {
      if (evalSeqRef.current !== seq || latestDraftInputKeyRef.current !== targetInputKey) return;
      if (error instanceof ApiClientError && error.code === "AIC-AUTH-2008") {
        setCalculationAuthRequired(true);
        setCalculationError(intl("components_pages_ManualSchedulePage.signInRequiredForManualCalculation"));
        return;
      }
      if (
        isOffline
        || (typeof navigator !== "undefined" && navigator.onLine === false)
        || (error instanceof ApiClientError && error.isNetworkError === true)
      ) {
        setCalculationError(intl("components_pages_ManualSchedulePage.offlineRequiredForManualCalculation"));
        return;
      }
      setCalculationError(error instanceof Error ? error.message : "@manual:calculationFailed");
    }
  }

  async function prepareMaaImport(file: File, signal: AbortSignal) {
    if (file.size > 5 * 1024 * 1024) {
      throw new Error(intl("components_pages_ManualSchedulePage.scheduleFileTooLarge"));
    }
    try {
      const text = await file.text();
      signal.throwIfAborted();
      const response = await importSchedule({
        raw_text: text,
        format_hint: showMower ? "auto" : "maa",
        current_layout: layout as unknown as ScheduleImportRequest["current_layout"],
        operbox: operbox.length > 0 ? operbox : undefined,
      }, signal);
      signal.throwIfAborted();
      const { layout: importedLayout, draft: converted, detectedFormat, lossyNotes } =
        createManualScheduleDraftFromImportResponse(response, sourceOperbox);
      const reconciled = reconcileManualScheduleDraft(
        converted,
        importedLayout,
        operbox,
        Boolean(converted.importContext),
      );
      setExportLossyNotes(lossyNotes);
      setMaaImportPreview({
        format: detectedFormat,
        fileName: file.name,
        draft: reconciled,
        layout: importedLayout,
        sourceShiftCount: response.schedule.shifts.length,
        importedShiftCount: reconciled.shifts.length,
        sourceAssignmentCount: Math.max(countDraftAssignments(converted), countDraftAssignments(reconciled)),
        importedAssignmentCount: countDraftAssignments(reconciled),
      });
    } catch (error) {
      signal.throwIfAborted();
      if (isOfflineScheduleError(error)) {
        throw new Error(intl("components_pages_ManualSchedulePage.offlineImportFailed"), { cause: error });
      }
      if (
        error instanceof ApiClientError
        && (
          error.isNetworkError
          || error.retryable
          || error.retryAfterSeconds !== undefined
          || error.code.startsWith("AIC-SYS-")
          || error.code.startsWith("AIC-RATE-")
          || error.code.startsWith("AIC-AUTH-")
        )
        && error.message.trim().length > 0
      ) {
        throw new Error(error.message, { cause: error });
      }
      throw new Error(showMower ? intl("components_pages_ManualSchedulePage.invalidMowerOrMaaSchedule") : en === "en"
        ? intl("components_pages_ManualSchedulePage.invalidMaaSchedule")
        : error instanceof Error ? error.message : intl("components_pages_ManualSchedulePage.invalidMaaSchedule"), { cause: error });
    }
  }

  function confirmMaaImport() {
    if (!maaImportPreview) return;
    setMoodRevision(value => value + 1);
    const imported = maaImportPreview.draft;
    setLegacyDraftPendingAction(false);
    setHasLocalDraft(true);
    setEvaluatedKey("");
    onImportedLayoutChange(maaImportPreview.layout);
    setDraft(imported);
    setRestored(true);
    onShiftDurationsChange(imported.shifts.map((shift) => shift.durationHours));
    onShiftStartTimeChange(imported.startTime);
    onScheduleModeChange(imported.scheduleMode);
    onFiammettaEnabledChange(imported.fiammettaEnabled);
    setMaaImportPreview(null);
  }

  const closeMobileTools = () => { if (mobileToolsRef.current) mobileToolsRef.current.open = false; };
  const importFileButton = (mobile = false) => <FileUploadDialog
      title={intl("components_pages_ManualSchedulePage.importScheduleFile")}
      description={intl("FileUpload.scheduleDescription")}
      extensions={[".json", ".jsonc", ".txt"]}
      successFocus={() => false}
      returnFocus={() => maaImportReturnFocus.current}
      onFiles={([file], signal) => prepareMaaImport(file, signal)}
      trigger={<Button type="button" variant={mobile ? "ghost" : "outline"} size="sm" onClick={event => {
        maaImportReturnFocus.current = mobile ? mobileToolsRef.current?.querySelector("summary") ?? null : event.currentTarget;
        closeMobileTools();
      }}><Upload />{intl("components_pages_ManualSchedulePage.importScheduleFile")}</Button>}
    />;
  const importConfirmation = maaImportPreview && <Suspense fallback={null}><MaaImportDialog maaImportPreview={maaImportPreview} confirmMaaImport={confirmMaaImport} onCancel={() => setMaaImportPreview(null)} finalFocus={maaImportReturnFocus} /></Suspense>;

  if (!operbox?.some((operator) => operator.own) && !initialPosterDocument && !draft.importContext && !hasLocalDraft && !suppliedResult && !legacyDraftPendingAction) {
    return (
      <section className="flex min-h-[calc(100svh-9rem)] items-center justify-center py-8" aria-labelledby="manual-schedule-empty-title" data-manual-schedule-empty>
        <div className="w-full max-w-2xl border border-[#313131]/15 bg-[#F3F1EA] px-6 py-12 text-center shadow-[0_18px_45px_rgb(49_49_49/0.08)] sm:px-10">
          <span className="mx-auto grid size-12 place-items-center bg-[#313131] text-[#FFD800]" aria-hidden="true"><Sparkles /></span>
          <h1 id="manual-schedule-empty-title" className="mt-5 text-2xl font-semibold tracking-tight">{intl("components_pages_ManualSchedulePage.buildAManualSchedule")}</h1>
          <p className="mx-auto mt-3 max-w-lg text-sm leading-6 text-muted-foreground">{intl("components_pages_ManualSchedulePage.chooseAnOperatorBoxBaseLayoutShiftCountAnd")}</p>
          <div className="mt-7 flex flex-wrap items-center justify-center gap-2">
            {importFileButton()}
            <Button type="button" size="lg" className="min-h-11" onClick={onOpenSetup}><Settings2 />{intl("components_pages_ManualSchedulePage.configureBoxLayout")}</Button>
          </div>
          {importConfirmation}
        </div>
      </section>
    );
  }

  const fiammettaTarget = draft.shifts[activeShift]?.fiammettaTarget;
  const fiammettaPortrait = fiammettaTarget ? operatorPortraitFor(fiammettaTarget) : null;
  const hasFiammetta = ownedOperators.some((operator) => operator.name === "菲亚梅塔");
  const sourceVariantLabel = draft.source?.variant === "progression-adjusted"
    ? (intl("components_pages_ManualSchedulePage.progressionAdjustedPlan"))
    : (intl("components_pages_ManualSchedulePage.originalPlan"));
  const previousRoomTitle = pendingMove ? rows.find((row) => row.roomId === pendingMove.conflict.roomId)?.title ?? pendingMove.conflict.roomId : "";
  const nextRoomTitle = pendingMove ? rows.find((row) => row.roomId === pendingMove.target.roomId)?.title ?? pendingMove.target.roomId : "";
  const summaryShift = replayState.replay && replayState.shift !== null ? replayState.shift : activeShift;
  const summaryFiammettaTarget = draft.shifts[summaryShift]?.fiammettaTarget ?? null;
  const summaryFiammettaPortrait = summaryFiammettaTarget ? operatorPortraitFor(summaryFiammettaTarget) : null;

  const renderBoard = (simulation: MoodBoardState | null, visibility?: MoodVisibilityStore) => (
    <div data-manual-editor-board data-board-mode={simulation ? "simulation" : "edit"}>
      <MoodLayerVisibilityContext.Provider value={visibility ?? null}>
      <ScheduleBoard
        rows={simulation?.rows ?? rows}
        layout={layout}
        planRevision={simulation ? `mood-${simulation.cycle}-${simulation.shift}` : `manual-${activeShift}`}
        simulation={simulation ? simulation.store : undefined}
        eliteByOperator={eliteByOperator}
        levelByOperator={levelByOperator}
        activeShift={simulation?.shift ?? activeShift}
        searchQuery={scheduleQuery}
        toolbarNoticeSlot={!simulation && (
          unsupportedSpecialTradeNotices.length > 0
          || generalEvaluationWarnings.length > 0
          || Boolean(result?.schedule.dorm_locks?.length)
          || exportLossyNotes.length > 0
          || activeDormOperators.length > 0
          || readableDraftDormLocks.length > 0
        ) ? (
          <div className="flex flex-col gap-2">
            {activeDormOperators.length > 0 || readableDraftDormLocks.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5 text-xs" data-dorm-locks-bar>
                <span className="font-medium text-muted-foreground" title={intl("components_pages_ManualSchedulePage.dormLocksHint")}>
                  {intl("components_pages_ManualSchedulePage.dormLocksLabel")}
                </span>
                {effectiveCycles > 1 ? (
                  <select
                    aria-label={intl("components_pages_ManualSchedulePage.dormLockCycleSelect")}
                    data-dorm-lock-cycle-select
                    className="h-7 rounded-md border border-input bg-background px-2 text-xs"
                    value={activeDormLockCycle === null ? "all" : String(activeDormLockCycle)}
                    onChange={(event) => {
                      const raw = event.target.value;
                      setSelectedDormLockCycle(raw === "all" ? null : Number(raw));
                    }}
                  >
                    <option value="all">{intl("components_pages_ManualSchedulePage.allCycles")}</option>
                    {Array.from({ length: effectiveCycles }, (_, cycleIndex) => (
                      <option key={cycleIndex} value={String(cycleIndex)}>
                        {intl("components_pages_ManualSchedulePage.cycleOption", { cycle: cycleIndex + 1 })}
                      </option>
                    ))}
                  </select>
                ) : null}
                {activeDormOperators.map((operator) => {
                  const locked = isDormOperatorLocked(draft, activeShift, operator, activeDormLockCycle ?? 0);
                  return (
                    <Button
                      key={operator}
                      type="button"
                      size="sm"
                      variant={locked ? "secondary" : "outline"}
                      className="h-7 gap-1 px-2 text-xs"
                      aria-pressed={locked}
                      data-dorm-lock-operator={operator}
                      onClick={() => toggleShiftDormLock(operator, activeDormLockCycle ?? undefined)}
                    >
                      {locked ? <Lock className="size-3" aria-hidden="true" /> : <LockOpen className="size-3" aria-hidden="true" />}
                      {localizedOperatorName(operator, locale, gameCatalog)}
                    </Button>
                  );
                })}
                {readableDraftDormLocks.length ? (
                  <span className="text-muted-foreground" data-draft-dorm-locks>
                    {readableDraftDormLocks.join("、")}
                  </span>
                ) : null}
              </div>
            ) : null}
            {result?.schedule.dorm_locks?.length ? (
              <p className="text-xs text-muted-foreground" data-effective-dorm-locks>
                {intl("components_pages_ManualSchedulePage.effectiveDormLocks", {
                  locks: result.schedule.dorm_locks.map(formatReadableDormLock).join("、"),
                })}
              </p>
            ) : null}
            {unsupportedSpecialTradeNotices.length ? (
              <div className="flex flex-col gap-1" data-unsupported-special-trade>
                {unsupportedSpecialTradeNotices.map((warning, index) => {
                  const room = rows.find((row) => row.roomId === warning.roomId);
                  const operators = (warning.operators ?? []).map((token) => {
                    const [name, elite] = token.split("#");
                    return `${intl("components_pages_ManualSchedulePage.eliteShort")}${elite}_${name}`;
                  }).join("、");
                  return (
                    <p key={`unsupported-special-trade-${index}`} role="status" className="text-sm text-amber-700">
                      {intl("components_pages_ManualSchedulePage.unsupportedSpecialTrade", {
                        shift: (warning.shiftIndex ?? 0) + 1,
                        room: room?.title ?? warning.roomId ?? "",
                        operators,
                      })}
                    </p>
                  );
                })}
              </div>
            ) : null}
            {generalEvaluationWarnings.length ? (
              <ul className="space-y-0.5 text-xs text-amber-800" role="status" data-manual-evaluation-warnings>
                {generalEvaluationWarnings.map((warning, index) => (
                  <li key={`manual-warning-${index}`}>{warning.message}</li>
                ))}
              </ul>
            ) : null}
            {exportLossyNotes.length ? (
              <div className="text-xs text-muted-foreground" data-maa-lossy-notes>
                <span className="font-medium">{intl("components_pages_ManualSchedulePage.maaLossyNotesTitle")}：</span>
                {exportLossyNotes.join("；")}
              </div>
            ) : null}
          </div>
        ) : null}
        viewModeActionSlot={!simulation && (
          <div className="flex flex-wrap items-center gap-2">
            {dormRooms.length > 0 ? (
              <Button type="button" variant="outline" size="sm" onClick={openDormBatchPicker}>
                {intl("components_pages_ManualSchedulePage.dormBatchEdit", { capacity: dormBatchCapacity })}
              </Button>
            ) : null}
            <Button type="button" variant="outline" size="sm" disabled={activeShift <= 0} onClick={restPreviousShift}>
              {intl("components_pages_ManualSchedulePage.restPreviousShift")}
            </Button>
            <Button type="button" variant="destructive" size="sm" onClick={() => setClearShiftConfirmationOpen(true)}>
              <Trash2 />{intl("components_pages_ManualSchedulePage.clearEveryFacilityInShift")}
            </Button>
          </div>
        )}
        shiftTabsSlot={simulation ? <span className="text-sm text-muted-foreground">{intl("MoodSimulation.position",{cycle:simulation.cycle+1,shift:simulation.shift+1})}</span> : (
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2" data-manual-shift-actions>
            <ShiftTabs
              shifts={draft.shifts.map((shift, index) => ({
                duration_hours: shift.durationHours,
                name: shift.name ?? `shift-${index + 1}`,
              }))}
              durations={draft.shifts.map((shift) => shift.durationHours)}
              labels={draft.scheduleMode === "period" ? shiftRanges.map((range, index) => ({
                content: <>
                  {intl("components_pages_ManualSchedulePage.shift", { shift: index + 1 })}
                  {" · "}<span className="font-number">{range.startTime}–{range.endTime}</span>
                  {intl("components_pages_ManualSchedulePage.durationParenthetical", { duration: formatManualShiftDuration(range.durationMinutes, en) })}
                </>,
                ariaLabel: intl("components_pages_ManualSchedulePage.shiftRange", {
                  shift: index + 1,
                  startTime: range.startTime,
                  endTime: range.endTime,
                  duration: formatManualShiftDuration(range.durationMinutes, en),
                }),
              })) : undefined}
              wrap
              active={activeShift}
              control={shiftViewControl}
              onChange={setActiveShift}
            />
            {hasFiammetta ? (
              <FiammettaTargetChip
                target={fiammettaEnabled ? fiammettaTarget : null}
                portrait={fiammettaEnabled ? fiammettaPortrait : null}
                onClick={() => {
                  if (!fiammettaEnabled) onFiammettaEnabledChange(true);
                  openFiammettaPicker();
                }}
              />
            ) : null}
          </div>
        )}
        onSlotClick={simulation ? undefined : handleSlotClick}
        onDormLockToggle={simulation ? undefined : (roomId, slotIndex) => {
          setSortSelection(null);
          setDraft((current) => toggleManualDormLock(
            current,
            layout,
            activeShift,
            roomId,
            slotIndex,
            activeDormLockCycle ?? undefined,
            effectiveCycles,
          ));
        }}
        sortRoomId={!simulation && allowReplacementOperatorSort ? sortRoomId : null}
        sortSelection={simulation ? null : sortSelection}
        onSortToggle={!simulation && allowReplacementOperatorSort ? toggleSortMode : undefined}
        onSortSlotClick={simulation ? undefined : handleSortSlotClick}
        viewModeControl={scheduleViewControl}
        hideImages={!showImages}
        renderListRoomActions={simulation ? undefined : (row, position) => (
          <ManualScheduleRoomActions
            row={row}
            position={position}
            roomTitle={localizedRoomTitle(row.title, row.group, locale, gameCatalog)}
            onClearRoom={clearRoom}
            onDormAutofillChange={setDormAutofill}
            droneTargetRoomId={draft.shifts[activeShift]?.droneTargetRoomId}
            onDroneTargetChange={toggleDroneTarget}
            sortMode={sortRoomId === row.roomId}
            onSortToggle={allowReplacementOperatorSort ? toggleSortMode : undefined}
          />
        )}
        onClearRoom={simulation ? undefined : clearRoom}
        onDormAutofillChange={simulation ? undefined : setDormAutofill}
        droneTargetRoomId={simulation ? undefined : draft.shifts[activeShift]?.droneTargetRoomId}
        onDroneTargetChange={simulation ? undefined : toggleDroneTarget}
        onManualSkillEfficiencyChange={simulation ? undefined : setRoomSkillEfficiency}
        onFactoryRecipeChange={handleFactoryRecipeChange}
        onTradeOrderChange={handleTradeOrderChange}
        roomProducts={simulation ? activeRoomProductsForBoard : activeRoomProducts}
        compactProductControls={!simulation}
      />
      </MoodLayerVisibilityContext.Provider>
    </div>
  );

  const runNativeEvaluation = () => { closeMobileTools(); void calculateSchedule("native"); };
  const runPaperEvaluation = () => { closeMobileTools(); void calculateSchedule("manual"); };
  const scheduleTools = (mobile = false) => <>
    {draft.source ? <Button type="button" variant="ghost" size="sm" onClick={() => { closeMobileTools(); onOpenCalculator(); }}>
      <ArrowLeft />{intl("components_pages_ManualSchedulePage.backToCalculation")}
    </Button> : null}
    <Button type="button" variant={mobile ? "ghost" : "outline"} size="sm" onClick={() => { closeMobileTools(); onOpenSetup(); }}><Settings2 />{intl("components_pages_ManualSchedulePage.configureBoxLayout")}</Button>
    <Button type="button" variant={mobile ? "ghost" : "outline"} size="sm" onClick={() => { closeMobileTools(); setMoodSettingsOpen(true); }}><Settings2 />{intl("MoodSimulation.settings")}</Button>
    <Button type="button" variant={mobile ? "ghost" : "outline"} size="sm" onClick={runNativeEvaluation} disabled={evaluationPending || calculationAuthPending} title={calculationAuthPending ? intl("components_pages_ManualSchedulePage.authPendingForManualCalculation") : undefined}><Sparkles />{intl("components_pages_ManualSchedulePage.calculateBasedOnSchedule")}</Button>
    <Button type="button" variant={mobile ? "ghost" : "outline"} size="sm" onClick={runPaperEvaluation} disabled={evaluationPending || calculationAuthPending} title={calculationAuthPending ? intl("components_pages_ManualSchedulePage.authPendingForManualCalculation") : undefined}><Sparkles />{intl("components_pages_ManualSchedulePage.calculateBasedOnEfficiency")}</Button>
    {importFileButton(mobile)}
  </>;

  return (
    <div className="min-h-[calc(100svh-9rem)] py-2" data-manual-schedule-page>
      <header className="mb-3 grid grid-cols-[auto_minmax(0,1fr)] items-start gap-2 md:mb-4 md:flex md:flex-wrap md:items-center">
        <div className={`relative col-span-2 min-w-0 md:min-w-[240px] md:flex-1 ${!mobileSearchOpen && !scheduleQuery ? "max-md:hidden" : ""}`}>
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input ref={searchInputRef} value={scheduleQuery} onChange={(event) => setScheduleQuery(event.target.value)} className="pl-9 max-md:h-11 max-md:pr-11" aria-label={intl("components_pages_ManualSchedulePage.searchThisManualSchedule")} placeholder={intl("components_pages_ManualSchedulePage.searchOperatorsOrRooms")} />
          <Button type="button" size="icon" variant="ghost" className="absolute right-0 top-0 size-11 md:hidden" aria-label={intl("components_pages_InfraCalculator.clearScheduleSearch")} onClick={() => { setScheduleQuery(""); setMobileSearchOpen(false); searchToggleRef.current?.focus(); }}><X /></Button>
        </div>
        <div className="hidden md:contents">{scheduleTools()}</div>
        <div className="relative flex min-w-0 items-center gap-2 md:hidden">
          <Button ref={searchToggleRef} type="button" size="icon" variant="outline" className="size-11" aria-label={intl("components_pages_ManualSchedulePage.searchThisManualSchedule")} aria-expanded={mobileSearchOpen || Boolean(scheduleQuery)} onClick={() => { setMobileSearchOpen(true); requestAnimationFrame(() => searchInputRef.current?.focus()); }}><Search /></Button>
          <details ref={mobileToolsRef} className="shrink-0" data-manual-more-tools>
            <summary aria-label={intl("components_pages_InfraCalculator.moreTools")} title={intl("components_pages_InfraCalculator.moreTools")} className="flex size-11 cursor-pointer list-none items-center justify-center rounded-lg border border-border bg-background marker:content-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FFD800]"><Ellipsis className="size-4" aria-hidden="true" /></summary>
            <div className="absolute left-0 top-[calc(100%+0.35rem)] z-30 grid w-[min(18rem,calc(100vw-1.5rem))] gap-2 border border-border bg-background p-2 shadow-lg [&_button]:h-auto [&_button]:min-h-11 [&_button]:min-w-0 [&_button]:w-full [&_button]:justify-start [&_button]:whitespace-normal">{scheduleTools(true)}</div>
          </details>
        </div>
        <Button type="button" size="sm" className="min-w-0 max-md:h-auto max-md:min-h-11 max-md:whitespace-normal max-md:px-3 max-md:py-2 max-md:text-xs" disabled={exportingSchedule} onClick={() => void exportMaa()}><Download />{intl("components_pages_ManualSchedulePage.exportMaa")}</Button>
        {showMower ? <Button type="button" variant="outline" size="sm" disabled={exportingSchedule} onClick={() => setMowerExportOpen(true)}><Download />{intl("components_pages_ManualSchedulePage.exportMower")}</Button> : null}
      </header>
      {maaImportError ? (
        <p className="mb-3 text-sm text-destructive" role="alert">
          {maaImportError}
        </p>
      ) : null}
      {multiCycleNotice ? (
        <p className="mb-3 text-xs text-muted-foreground" role="status" data-maa-multi-cycle-notice>
          {multiCycleNotice}
        </p>
      ) : null}
      {legacyDraftPendingAction ? (
        <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-3 border border-amber-700/35 bg-amber-50 px-3 py-2.5 text-sm text-amber-950" data-legacy-manual-draft-notice>
          <span>{intl("components_pages_ManualSchedulePage.legacyIncompatibleDraftNotice")}</span>
          <Button type="button" size="sm" variant="outline" data-confirm-clear-legacy-draft onClick={confirmClearLegacyDraft}>
            {intl("components_pages_ManualSchedulePage.confirmClearLegacyDraft")}
          </Button>
        </div>
      ) : null}

      <div className="mb-4 border-y border-border/70 bg-muted/25 px-3 py-3">
        <div className="flex min-w-0 items-baseline gap-3" data-manual-draft-info>
          <p className="shrink-0 whitespace-nowrap text-sm font-medium">{intl("components_pages_ManualSchedulePage.manualDraft")} · <span className="font-number">{layout.template}</span></p>
          <p className="min-w-0 truncate text-xs text-muted-foreground" title={`${sourceName ?? intl("components_pages_ManualSchedulePage.currentOperatorBox")} · ${ownedOperators.length} ${intl("components_pages_ManualSchedulePage.owned")}`} data-manual-draft-source={draft.source?.variant ?? "standalone"}>
            {draft.source ? (intl("components_pages_ManualSchedulePage.basedOn", { sourceVariantLabel: sourceVariantLabel })) : null}
            {draft.source ? " · " : null}
            {sourceName ?? (intl("components_pages_ManualSchedulePage.currentOperatorBox"))} · {ownedOperators.length} {intl("components_pages_ManualSchedulePage.owned")}
          </p>
          {resultOutdated ? (
            <p className="shrink-0 whitespace-nowrap text-xs font-medium text-destructive" role="status" data-manual-result-outdated>
              {intl("components_pages_ManualSchedulePage.resultOutdated")}
            </p>
          ) : null}
        </div>
      </div>

      {externalNames.length ? <p className="mb-3 text-xs text-muted-foreground">{rawText.rich(rawLocale, "exampleTrainingLevelsFromThisScheduleNotPersonalOwnership", { part1: richValue((externalNames.join("、"))) })}</p> : null}
      <ManualProductionSummary
        result={result}
        activeShift={summaryShift}
        controlsSlot={replayState.replay && replayState.shift === null ? (
          <Skeleton className="col-span-2 min-h-[84px]" />
        ) : (
          <PlanSupportSummary
            droneTargetRoomId={draft.shifts[summaryShift]?.droneTargetRoomId}
            layout={layout}
            target={fiammettaEnabled ? summaryFiammettaTarget : null}
            portrait={fiammettaEnabled ? summaryFiammettaPortrait : null}
            automatic={false}
            automaticDisabled
            onChooseFacility={() => { if (!replayState.replay) setDronePickerOpen(true); }}
          />
        )}
      />

      {calculationError ? (
        <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 text-sm text-destructive" data-manual-calculation-error>
          <span>{calculationError === "@manual:calculationFailed" ? rawText.text(rawLocale, "calculationFailed") : calculationError}</span>
          {calculationAuthRequired && onRequireWebsiteAccount ? (
            <Button type="button" size="sm" variant="outline" onClick={onRequireWebsiteAccount} data-manual-auth-signin>
              {intl("components_pages_ManualSchedulePage.signInAction")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {storageWarning ? <p className="mb-3 text-sm text-amber-700" role="status">{storageWarning}</p> : null}

      {restored && <Suspense fallback={<Skeleton className="mt-8 h-48 w-full" />}>
        <MoodSimulationPanel key={moodRevision} layout={layout} operbox={operbox ?? []} draft={draft}
          authenticated={authenticated}
          authPending={authPending}
          onRequireWebsiteAccount={onRequireWebsiteAccount}
          isOffline={isOffline}
          persistSettings={persistDraft}
          cycles={effectiveCycles}
          minCycles={inferCycleCountFromDormLocks(draft.dormLocks)}
          onCyclesChange={setMoodCycles}
          onReplayShiftChange={setReplayState}
          renderBoard={renderBoard}
          view={view} onViewChange={setView}
          posterContent={posterVisited ? posterSettings && posterDocument
            ? <Suspense fallback={<Skeleton className="h-64 w-full" />}><PosterWorkbench document={posterDocument}
              generateMaaPresetQueues={generateMaaPresetQueues}
              onChange={updatePoster} onImport={importPoster} onSelect={selectPosterSlot}
              result={resultOutdated ? null : result} pending={evaluationPending || calculationAuthPending} onCalculate={calculateSchedule} /></Suspense>
            : posterLoadError ? <div role="alert" className="space-y-2"><p>{posterLoadError}</p><Button onClick={() => { void ensurePosterReady(); }}>{uiText.text(en, "retry")}</Button></div>
              : <Skeleton className="h-64 w-full" /> : null}
          settingsOpen={moodSettingsOpen} onSettingsOpenChange={setMoodSettingsOpen}
          fiammettaEnabled={fiammettaEnabled} onFiammettaEnabledChange={onFiammettaEnabledChange}
          onTargetChange={(shift, target) => setDraft(current => ({
            ...current, shifts: current.shifts.map((item, index) => index === shift ? { ...item, fiammettaTarget: target } : item),
          }))} />
      </Suspense>}

      {dronePickerOpen ? <DroneTargetPicker
        rows={rows}
        targetRoomId={draft.shifts[activeShift]?.droneTargetRoomId}
        manualSelection={false}
        onTargetChange={toggleDroneTarget}
        onOpenChange={setDronePickerOpen}
      /> : null}

      <Dialog open={clearShiftConfirmationOpen} onOpenChange={setClearShiftConfirmationOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{intl("components_pages_ManualSchedulePage.clearEveryFacilityQuestion")}</DialogTitle>
            <DialogDescription>
              {intl("components_pages_ManualSchedulePage.clearShiftDescription", { shift: activeShift + 1 })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setClearShiftConfirmationOpen(false)}>{intl("components_pages_ManualSchedulePage.cancel")}</Button>
            <Button type="button" variant="destructive" onClick={clearCurrentShift}><Trash2 />{intl("components_pages_ManualSchedulePage.clearCurrentShift")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(picker)} onOpenChange={(open) => { if (!open) setPicker(null); }}>
        <DialogContent className="grid max-h-[min(820px,calc(100svh-1rem))] w-[calc(100vw-1rem)] max-w-[calc(100vw-1rem)] grid-rows-[auto_minmax(0,1fr)] overflow-hidden sm:w-[calc(100vw-2rem)] sm:max-w-[min(960px,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle>{picker?.kind === "poster-hanger" ? rawText.text(rawLocale, "chooseADormitoryDecorationOperator") : picker?.kind === "fiammetta" ? (intl("components_pages_ManualSchedulePage.fiammettaMoraleTarget")) : (intl("components_pages_ManualSchedulePage.assign", { value2: en === "en" ? (((selectedRoom?.title ?? intl("components_pages_ManualSchedulePage.room")))) : (((selectedRoom?.title ?? intl("components_pages_ManualSchedulePage.facility")))) }))}</DialogTitle>
            <DialogDescription>{picker?.kind === "poster-hanger" ? rawText.text(rawLocale, "usedOnlyInTheSchedulePosterThisOperatorIs") : picker?.kind === "fiammetta" ? (intl("components_pages_ManualSchedulePage.thisTargetIsStoredOnlyForTheActiveShift")) : (intl("components_pages_ManualSchedulePage.onlyOwnedOperatorsInTheCurrentBoxAreShown"))}</DialogDescription>
          </DialogHeader>
          <SkeletonSuspense className="min-h-0 [&>[data-skeleton-swap-content]]:grid [&>[data-skeleton-swap-content]]:min-h-0" fallback={<div className="grid min-h-64 content-start gap-3 px-5 pb-5 sm:px-7"><Skeleton className="h-11" /><Skeleton className="h-24" /><div className="grid grid-cols-4 gap-3">{Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="h-20" />)}</div></div>}>
          <ScrollArea className="min-h-0" viewportClassName="overflow-x-hidden" viewportProps={{ ref: pickerScrollContainerRef, onScroll: handlePickerScroll }}>
          <DialogBody className="block pt-1 pb-5 sm:pb-6" data-manual-operator-picker>
            <div className="mb-3">
              <OperatorSearch
                autoFocus
                value={pickerQuery}
                label={intl("components_pages_ManualSchedulePage.searchSelectableOperatorsAndSkills")}
                placeholder={intl("components_pages_ManualSchedulePage.searchOperatorSkillOrEffect")}
                onChange={(value) => {
                  setPickerQuery(value);
                  setPickerPage(1);
                }}
              />
            </div>

            {picker?.kind === "slot" ? (
              <div className="grid gap-1">
                <div className="flex min-w-0 items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <SkillFilterRow label={skillFilters("room")}>
                      <SkillRoomTagBar selected={pickerRoomFilter} onChange={changePickerRoomFilter} />
                    </SkillFilterRow>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {selectedOperator && layout.rooms.find((room) => room.id === picker.roomId)?.kind === "dormitory" ? (
                      <Button
                        type="button"
                        variant={isDormOperatorLocked(draft, activeShift, selectedOperator, activeDormLockCycle ?? 0) ? "secondary" : "outline"}
                        size="sm"
                        className="px-2 text-xs max-sm:min-h-8"
                        aria-pressed={isDormOperatorLocked(draft, activeShift, selectedOperator, activeDormLockCycle ?? 0)}
                        data-slot-dorm-lock
                        onClick={() => toggleShiftDormLock(selectedOperator, activeDormLockCycle ?? undefined)}
                      >
                        {isDormOperatorLocked(draft, activeShift, selectedOperator, activeDormLockCycle ?? 0)
                          ? <><Lock className="size-3.5" />{intl("components_pages_ManualSchedulePage.unlockDormOperator")}</>
                          : <><LockOpen className="size-3.5" />{intl("components_pages_ManualSchedulePage.lockDormOperator")}</>}
                      </Button>
                    ) : null}
                    <Button type="button" variant="destructive" size="sm" className="px-2 text-xs max-sm:min-h-8" onClick={() => chooseOperator(null)}><Trash2 />{intl("components_pages_ManualSchedulePage.clearSlot")}</Button>
                  </div>
                </div>
                <SkillFilterRow label={skillFilters("tag")}>
                  {availableSkillTags.length > 0
                    ? <SkillTagBar tags={availableSkillTags} selected={pickerSkillTag} onChange={changePickerSkillTag} />
                    : <div className="flex min-h-7 items-center text-xs text-muted-foreground max-sm:min-h-11" data-empty-skill-tags>{intl("components_pages_ManualSchedulePage.noSkillTagsAvailable")}</div>}
                </SkillFilterRow>
              </div>
            ) : null}

            {picker?.kind === "fiammetta" ? (
              <div className="flex justify-end">
                <Button type="button" variant="destructive" size="sm" className="px-2 text-xs max-sm:min-h-8" data-manual-clear-morale-target onClick={() => chooseOperator(null)}><Trash2 />{intl("components_pages_ManualSchedulePage.clearSlot")}</Button>
              </div>
            ) : null}

            {picker?.kind === "poster-hanger" ? (
              <div className="flex justify-end">
                <Button type="button" variant="destructive" size="sm" className="px-2 text-xs max-sm:min-h-8" onClick={() => chooseOperator(null)}>{rawText.rich(rawLocale, "clearDecorationSlot", { part1: richValue((<Trash2 />)) })}</Button>
              </div>
            ) : null}

            <div className="mt-1" role="group" aria-label={skillFilters("rarity")}>
              <SkillFilterRow label={skillFilters("rarity")}>
                <OperatorRarityFilter
                  value={pickerRarity === null ? "all" : String(pickerRarity)}
                  onChange={(value) => {
                    setPickerRarity(value === "all" ? null : Number(value));
                    setPickerPage(1);
                  }}
                />
              </SkillFilterRow>
            </div>

            <div className="mt-2 flex justify-end">
              <span className="font-number text-xs text-muted-foreground">{intl("components_pages_ManualSchedulePage.operatorCount", { count: filteredOperators.length })}</span>
            </div>

            <TooltipProvider delay={0} timeout={0}>
              <div ref={pickerResultsRef} className="relative mt-1 grid scroll-mt-2 grid-cols-[repeat(4,var(--manual-picker-portrait-size))] justify-between gap-x-2 gap-y-1 [--manual-picker-portrait-size:56px] min-[430px]:[--manual-picker-portrait-size:64px] sm:grid-cols-[repeat(8,var(--manual-picker-portrait-size))] min-[900px]:[--manual-picker-portrait-size:80px]">
                {visibleOperators.map((operator) => (
                  <ManualOperatorChoice
                    key={operator.id}
                    operator={operator}
                    selected={selectedOperator === operator.name || (picker?.kind === "fiammetta" && fiammettaTarget === operator.name)}
                    assignmentLabel={activeAssignmentRoomByOperator.get(operator.name)}
                    en={en}
                    tooltipDisabled={pickerScrolling}
                    onChoose={() => chooseOperator(operator.name)}
                  />
                ))}
                {Array.from({ length: emptyOperatorChoiceCount }, (_, index) => (
                  <div
                    key={`empty-${index}`}
                    className="invisible min-h-[calc(var(--manual-picker-portrait-size)+2.5rem)]"
                    aria-hidden="true"
                    data-manual-operator-placeholder
                  />
                ))}
                {visibleOperators.length === 0 ? <p className="pointer-events-none absolute inset-0 flex items-center justify-center text-center text-sm text-muted-foreground">{intl("components_pages_ManualSchedulePage.noMatchingOperators")}</p> : null}
              </div>
            </TooltipProvider>

            <div className="mt-4 border-t border-border/60 pt-3">
              <Pagination page={pickerPage} pageCount={pickerPageCount} onPageChange={changePickerPage} alwaysVisible />
            </div>
          </DialogBody>
          </ScrollArea>
          </SkeletonSuspense>
        </DialogContent>
      </Dialog>

      <Dialog open={dormBatchOpen} onOpenChange={setDormBatchOpen}>
        <DialogContent className="grid max-h-[min(900px,calc(100svh-1rem))] w-[calc(100vw-1rem)] max-w-[calc(100vw-1rem)] grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden sm:w-[calc(100vw-2rem)] sm:max-w-[min(960px,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle>{intl("components_pages_ManualSchedulePage.dormBatchEditTitle")}</DialogTitle>
            <DialogDescription>
              {intl("components_pages_ManualSchedulePage.dormBatchDescription", { capacity: dormBatchCapacity })}
            </DialogDescription>
          </DialogHeader>
          <ScrollArea className="min-h-0" viewportClassName="overflow-x-hidden">
            <DialogBody className="block pt-1 pb-5 sm:pb-6">
              <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
                <div className="min-w-0 flex-1 basis-48">
                  <OperatorSearch
                    autoFocus
                    value={pickerQuery}
                    label={intl("components_pages_ManualSchedulePage.searchAvailableOperators")}
                    placeholder={intl("components_pages_ManualSchedulePage.searchOperatorSkillOrEffect")}
                    onChange={(value) => { setPickerQuery(value); setPickerPage(1); }}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2" data-dorm-selection-actions>
                  <span className="font-number text-xs text-muted-foreground">
                    {intl("components_pages_ManualSchedulePage.dormBatchSelected", { count: dormBatchSelection.length, capacity: dormBatchCapacity })}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant={dormRestOnly ? "secondary" : "outline"}
                    disabled={activeShift === 0}
                    aria-pressed={dormRestOnly}
                    title={intl("components_pages_ManualSchedulePage.restRequiredDescription")}
                    onClick={() => {
                      if (activeShift === 0) return;
                      setDormRestOnly((current) => !current);
                      setPickerPage(1);
                    }}
                  >
                    {intl("components_pages_ManualSchedulePage.restRequired")}
                  </Button>
                  <Button type="button" size="sm" variant="outline" disabled={!dormRestOnly || dormFilteredOperators.length === 0} onClick={selectAllDormRestOperators}>
                    {intl("components_pages_ManualSchedulePage.selectAll")}
                  </Button>
                </div>
              </div>
              <div className="mb-2">
                <SkillFilterRow label={skillFilters("room")}>
                  <SkillRoomTagBar selected={pickerRoomFilter} onChange={changePickerRoomFilter} />
                </SkillFilterRow>
              </div>
              <div className="mb-2">
                <SkillFilterRow label={skillFilters("tag")}>
                  {availableSkillTags.length > 0
                    ? <SkillTagBar tags={availableSkillTags} selected={pickerSkillTag} onChange={changePickerSkillTag} />
                    : <div className="flex min-h-7 items-center text-xs text-muted-foreground">{intl("components_pages_ManualSchedulePage.noSkillTagsAvailable")}</div>}
                </SkillFilterRow>
              </div>
              <SkillFilterRow label={skillFilters("rarity")}>
                <OperatorRarityFilter
                  value={pickerRarity === null ? "all" : String(pickerRarity)}
                  onChange={(value) => { setPickerRarity(value === "all" ? null : Number(value)); setPickerPage(1); }}
                />
              </SkillFilterRow>
              <TooltipProvider delay={0} timeout={0}>
                <div data-dorm-operator-grid className="relative mt-3 grid grid-cols-4 grid-rows-3 gap-x-2 gap-y-2 [--manual-picker-portrait-size:56px] min-[430px]:[--manual-picker-portrait-size:64px] md:grid-cols-8 min-[900px]:[--manual-picker-portrait-size:80px]">
                  {dormVisibleOperators.map((operator) => (
                    <ManualOperatorChoice
                      key={operator.id}
                      operator={operator}
                      selected={dormBatchSelection.includes(operator.name)}
                      selectionNumber={dormBatchSelection.indexOf(operator.name) + 1 || undefined}
                      assignmentLabel={dormBatchSelection.includes(operator.name) ? intl("components_pages_ManualSchedulePage.selected") : undefined}
                      en={en}
                      tooltipDisabled={pickerScrolling}
                      onChoose={() => toggleDormBatchOperator(operator.name)}
                    />
                  ))}
                  {Array.from({ length: dormPickerPageSize - dormVisibleOperators.length }, (_, index) => (
                    <div key={`empty-dorm-${index}`} className="invisible min-h-[calc(var(--manual-picker-portrait-size)+2.5rem)]" aria-hidden="true" />
                  ))}
                  {dormVisibleOperators.length === 0 ? <p className="pointer-events-none absolute inset-0 flex items-center justify-center text-center text-sm text-muted-foreground">{intl("components_pages_ManualSchedulePage.noMatchingOperators")}</p> : null}
                </div>
              </TooltipProvider>
              <div className="mt-4 border-t border-border/60 pt-3">
                <Pagination page={dormPickerPage} pageCount={dormPickerPageCount} onPageChange={changePickerPage} alwaysVisible />
              </div>
            </DialogBody>
          </ScrollArea>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDormBatchOpen(false)}>{intl("components_pages_ManualSchedulePage.cancel")}</Button>
            <Button type="button" onClick={applyDormBatch}>{intl("components_pages_ManualSchedulePage.applyDormBatch")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {importConfirmation}

      <Dialog open={showMower && mowerExportOpen} onOpenChange={setMowerExportOpen}>
        <DialogContent className="max-w-[min(520px,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle>{intl("components_pages_ManualSchedulePage.mowerExportQuestion")}</DialogTitle>
            <DialogDescription>{intl("components_pages_ManualSchedulePage.mowerExportDetails", { shift: activeShift + 1 })}</DialogDescription>
          </DialogHeader>
          {effectiveCycles > 1 ? (
            <div className="flex items-center gap-2 px-5 pb-2 text-sm sm:px-7">
              <label htmlFor="mower-export-cycle-select" className="text-muted-foreground">{intl("components_pages_ManualSchedulePage.exportCycle")}</label>
              <select
                id="mower-export-cycle-select"
                data-mower-export-cycle
                className="h-9 rounded-md border border-input bg-background px-2.5 text-sm"
                value={String(activeMowerExportCycle)}
                onChange={(event) => setMowerExportCycle(Number(event.target.value))}
              >
                {Array.from({ length: effectiveCycles }, (_, cycleIndex) => (
                  <option key={cycleIndex} value={String(cycleIndex)}>
                    {intl("components_pages_ManualSchedulePage.cycleOption", { cycle: cycleIndex + 1 })}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setMowerExportOpen(false)}>{intl("components_pages_ManualSchedulePage.cancel")}</Button>
            <Button type="button" disabled={exportingSchedule} onClick={() => void exportMower()}><Download />{intl("components_pages_ManualSchedulePage.exportMower")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(pendingMove)} onOpenChange={(open) => { if (!open) setPendingMove(null); }}>
        <DialogContent className="max-w-[min(480px,calc(100vw-2rem))]">
          <DialogHeader><DialogTitle>{intl("components_pages_ManualSchedulePage.moveThisOperator")}</DialogTitle><DialogDescription>{intl("components_pages_ManualSchedulePage.isAlreadyAssignedToMoveThemToAndLeave", { previousRoomTitle: previousRoomTitle, nextRoomTitle: nextRoomTitle, value4: ((pendingMove?.operator ?? intl("components_pages_ManualSchedulePage.thisOperator"))) })}</DialogDescription></DialogHeader>
          <DialogFooter><Button type="button" variant="ghost" onClick={() => setPendingMove(null)}>{intl("components_pages_ManualSchedulePage.cancel")}</Button><Button type="button" onClick={confirmMove}>{intl("components_pages_ManualSchedulePage.moveOperator")}</Button></DialogFooter>
        </DialogContent>
      </Dialog>

    </div>
  );
}
