"use client";

import { lazyWithMessages } from "@/i18n/features-client";
import { useLocale as useRawLocale } from "use-intl";
import { createLocalizer as createRawLocalizer, richValue } from "@riic/arknights-domain/i18n/localize";
import type RawMessages from "../messages/zh-CN/AK_Raw_setup_dialog.json";
const rawText = createRawLocalizer<typeof RawMessages>("AK_Raw_setup_dialog");
import { createLocalizer as createUiLocalizer } from "@riic/arknights-domain/i18n/localize";
import type UiMessages from "../messages/zh-CN/AK_setup_dialog.json";
const uiText = createUiLocalizer<typeof UiMessages>("AK_setup_dialog");
import type { AppLocale } from "@riic/contracts/locale";
import { localize as localize_setup_dialog } from "./i18n/helpers/setup_dialog.ts";
import { useTranslations, useLocale } from "use-intl";

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Check, Database, ExternalLink, FileJson, ListChecks, Play, ScanLine, Trash2, Upload } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { SetupActionButton } from "@/components/setup/SetupActionButton";
import { ManualShiftStartStepper, ManualShiftTimeline } from "@/components/setup/ManualShiftTimeline";
import { SetupStepper } from "@/components/setup/SetupStepper";
import { RotationSettings } from "@/components/RotationSettings";
import { FiammettaSettings } from "@/components/FiammettaSettings";
import { SupportCombinationsSettings } from "@/components/SupportCombinationsSettings";
import { Input } from "@/components/ui/input";
import { WizardSteps } from "@/components/interior/wizard-steps";
import { useWebsiteSession } from "@/website-session";

import {
  DEFAULT_MANUAL_SHIFT_DURATIONS,
  resizeManualShiftDurations,
  manualShiftDurationsOf,
  snapManualShiftDurationsToHours,
  uniformManualShiftHours,
  type ManualScheduleMode,
  type ManualScheduleDraft,
} from "@/manual-schedule";
import {
  DEFAULT_MANUAL_SHIFT_START_TIME,
  MAX_MANUAL_SETUP_SHIFT_COUNT,
  MIN_MANUAL_SETUP_SHIFT_COUNT,
} from "@/manual-schedule-config";

import type { FactoryRecipe, PowerBudget, TradeOrder } from "@riic/arknights-domain/blueprint";
import { FileUploadDialog } from "@/components/FileUploadDialog";
import { messageRecord } from "@/i18n/translate";
import { LayoutEditor, PresetSelector } from "./components";
import { countOwned } from "@riic/arknights-domain/operbox";
import type { SetupStep } from "./onboarding";
import { ALLOWED_CYCLE_HOURS, AUTO_ROTATION_PREFIX, DEFAULT_ROTATION_PROFILE, isRotationProfile } from "@riic/arknights-domain/rotation-settings";
import type { CustomRotation } from "@riic/arknights-domain/rotation-settings";
import type { BaseBlueprint, BoxSource, DisplayError, OperBoxEntry, PresetDef, RoomProduct, SklandScheduleSnapshot } from "@riic/arknights-domain/types";

import type { MaaIssue } from "@riic/arknights-domain/maa-review";

const CLIENT_SKLAND_ENABLED = process.env.APP_CLIENT_SKLAND_ENABLED === "1";
const ManualOperboxPicker = lazyWithMessages(() => import("@/components/setup/ManualOperboxPicker").then((module) => ({ default: module.ManualOperboxPicker })), "apps/arknights/src/components/setup/ManualOperboxPicker.tsx");

const SETUP_STEP_ORDER: SetupStep[] = ["box", "layout", "facilities"];
/** 时间轴模式可选的周期档位，与求解器允许的 24/36/48 一致。 */
const CYCLE_STEPS = [24, 36, 48] as const;
const PANEL_TRANSITION = { type: "spring", stiffness: 420, damping: 38, mass: 0.55 } as const;
type OperatorInputMode = "skland" | "maa" | "manual";

type SetupDialogProps = {
  mode?: "calculator" | "manual";
  open: boolean;
  onOpenChange: (open: boolean) => void;
  operbox: OperBoxEntry[] | null;
  boxSource: BoxSource;
  fileName: string | null;
  inputMode: OperatorInputMode;
  onInputModeChange: (mode: OperatorInputMode) => void;
  maaPaste: string;
  onMaaPasteChange: (value: string) => void;
  inputError: string | null;
  resultClearWarningDismissed: boolean;
  sklandSnapshot?: SklandScheduleSnapshot | null;
  sklandBindingCount?: number;
  sklandConfigured?: boolean;
  sklandDisabledReason?: string | null;
  onOpenSkland?: () => void;
  onUseSklandSnapshot?: () => void;
  onMaaFile: (file: File, signal?: AbortSignal) => Promise<void>;
  onMaaPaste: (signal?: AbortSignal) => Promise<boolean>;
  onManualBox: (entries: OperBoxEntry[]) => void;
  workingCopy?: boolean;
  onRequireWebsiteAccount: () => void;
  presets: PresetDef[];
  preset: PresetDef;
  layout: BaseBlueprint;
  configurationKey: string;
  manualDraft?: ManualScheduleDraft | null;
  onManualProductChange?: (shiftIndex: number, roomId: string, product: RoomProduct) => void;
  /** 换班方式 key：named profile 或 custom_zb_16_8 一类的编码。 */
  rotationProfile: string;
  onRotationProfileChange: (value: string) => void;
  customRotation: CustomRotation;
  onCustomRotationChange: (value: CustomRotation) => void;
  supportCombinationsEnabled: boolean;
  onSupportCombinationsEnabledChange: (enabled: boolean) => void;
  manualShiftDurations?: number[];
  onManualShiftDurationsChange?: (durations: number[]) => void;
  manualShiftStartTime?: string;
  onManualShiftStartTimeChange?: (startTime: string) => void;
  manualScheduleMode?: ManualScheduleMode;
  onManualScheduleModeChange?: (mode: ManualScheduleMode) => void;
  fiammettaEnabled: boolean;
  onFiammettaEnabledChange: (enabled: boolean) => void;
  onPresetSelect: (preset: PresetDef) => void;
  onLayoutFile: (file: File, signal?: AbortSignal) => Promise<void>;
  onDownloadLayout: () => void;
  onRestoreResultClearWarning: () => void;
  storageNotice: DisplayError | null;
  onClearLocalData: () => void;
  onFactoryRecipeChange: (roomId: string, recipe: FactoryRecipe) => void;
  onTradeOrderChange: (roomId: string, order: TradeOrder) => void;
  onRoomLevelChange: (roomId: string, level: number) => void;
  recyclingRoomLevel: number;
  powerBudget: PowerBudget;
  onFinish: () => void;
  onSkip: () => void;
};

function sourceLabel(source: BoxSource, en: AppLocale): string {
  if (CLIENT_SKLAND_ENABLED && source === "skland") return localize_setup_dialog.text(en, "skland");
  if (source === "maa") return localize_setup_dialog.text(en, "maaImport");
  return localize_setup_dialog.text(en, "243FullE2Sample");
}

function formatSyncTime(timestamp: number | null | undefined, en: AppLocale): string {
  const date = timestamp && Number.isFinite(timestamp) ? new Date(timestamp * 1000) : null;
  if (!date || Number.isNaN(date.getTime())) return localize_setup_dialog.text(en, "notSynced");
  return new Intl.DateTimeFormat((en === "en" ? "en-US" : "zh-CN"), { dateStyle: "short", timeStyle: "short" }).format(date);
}

export function SetupDialog({
  mode = "calculator",
  open,
  onOpenChange,
  operbox,
  boxSource,
  fileName,
  inputMode,
  onInputModeChange,
  maaPaste,
  onMaaPasteChange,
  inputError,
  resultClearWarningDismissed,
  sklandSnapshot,
  sklandBindingCount = 0,
  sklandConfigured,
  sklandDisabledReason,
  onOpenSkland,
  onUseSklandSnapshot,
  onMaaFile,
  onMaaPaste,
  onManualBox,
  workingCopy = false,
  onRequireWebsiteAccount,
  presets,
  preset,
  layout,
  configurationKey,
  manualDraft,
  onManualProductChange,
  rotationProfile,
  onRotationProfileChange,
  customRotation,
  onCustomRotationChange,
  supportCombinationsEnabled,
  onSupportCombinationsEnabledChange,
  manualShiftDurations = [12, 6, 6],
  onManualShiftDurationsChange,
  manualShiftStartTime = DEFAULT_MANUAL_SHIFT_START_TIME,
  onManualShiftStartTimeChange,
  manualScheduleMode = "sequential",
  onManualScheduleModeChange,
  fiammettaEnabled,
  onFiammettaEnabledChange,
  onPresetSelect,
  onLayoutFile,
  onDownloadLayout,
  onRestoreResultClearWarning,
  storageNotice,
  onClearLocalData,
  onFactoryRecipeChange,
  onTradeOrderChange,
  onRoomLevelChange,
  recyclingRoomLevel,
  powerBudget,
  onFinish,
  onSkip,
}: SetupDialogProps) {
  const rawLocale = useRawLocale();
  const intl = useTranslations();
  const locale = useLocale();
  const en = locale;
  const { data: websiteSession } = useWebsiteSession();
  const [maaReview, setMaaReview] = useState<{ rows: Record<string, unknown>[]; issues: MaaIssue[]; name: string } | null>(null);
  const [maaChoices, setMaaChoices] = useState<Record<number, number>>({});
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [manualProductShift, setManualProductShift] = useState(0);
  const maaReviewRef = useRef<HTMLElement>(null);
  const maaSessionEpochRef = useRef(0);
  const maaAbortControllerRef = useRef<AbortController | null>(null);
  const openingSklandRef = useRef(false);
  const prevDialogContextRef = useRef({ open, workingCopy, mode });
  const importedOwnedCount = operbox?.filter((entry) => entry.own).length ?? 0;
  useEffect(() => {
    setManualProductShift((current) => Math.min(current, Math.max(0, (manualDraft?.shifts.length ?? manualShiftDurations.length) - 1)));
  }, [manualDraft?.shifts.length, manualShiftDurations.length]);
  const manualFacilityLayout = useMemo(() => {
    if (mode !== "manual") return layout;
    const shift = manualDraft?.shifts[manualProductShift];
    return {
      ...layout,
      rooms: layout.rooms.map((room) => {
        const product = shift?.rooms[room.id]?.product;
        return product ? { ...room, product } : room;
      }),
    };
  }, [layout, manualDraft, manualProductShift, mode]);
  function startMaaOperation(externalSignal?: AbortSignal): { epoch: number; controller: AbortController; cleanup: () => void } {
    const epoch = maaSessionEpochRef.current;
    maaAbortControllerRef.current?.abort();
    const controller = new AbortController();
    maaAbortControllerRef.current = controller;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    return {
      epoch,
      controller,
      cleanup: () => {
        externalSignal?.removeEventListener("abort", onExternalAbort);
        if (maaAbortControllerRef.current === controller) {
          maaAbortControllerRef.current = null;
        }
      },
    };
  }
  async function stageMaaReview(
    text: string,
    name: string,
    signal?: AbortSignal,
    epoch = maaSessionEpochRef.current,
  ): Promise<"staged" | "clean" | "aborted"> {
    try {
      const { inspectMaaProgress, normalizeMaaRarities } = await import("@riic/arknights-domain/maa-review");
      if (signal?.aborted || maaSessionEpochRef.current !== epoch) return "aborted";
      const rows = normalizeMaaRarities(JSON.parse(text));
      if (!Array.isArray(rows)) return "clean";
      const issues = inspectMaaProgress(rows);
      if (signal?.aborted || maaSessionEpochRef.current !== epoch) return "aborted";
      setMaaReview(null);
      setMaaChoices({});
      setReviewError(null);
      if (!issues.length) return "clean";
      setMaaReview({ rows, issues, name });
      return "staged";
    } catch {
      if (signal?.aborted || maaSessionEpochRef.current !== epoch) return "aborted";
      return "clean";
    }
  }
  async function confirmMaaReview() {
    if (!maaReview || maaReview.issues.some(issue => maaChoices[issue.index] === undefined)) return;
    const { epoch, controller, cleanup } = startMaaOperation();
    setReviewBusy(true);
    try {
      const rows = maaReview.rows.map((row, index) => {
        const issue = maaReview.issues.find(item => item.index === index);
        if (!issue) return row;
        const { own, elite, level } = issue.choices[maaChoices[index]];
        return { ...row, rarity: issue.rarity, own, elite, level };
      });
      await onMaaFile(new File([JSON.stringify(rows)], maaReview.name, { type: "application/json" }), controller.signal);
      if (controller.signal.aborted || maaSessionEpochRef.current !== epoch) return;
      setMaaReview(null);
      setNeedsFacilityReview(true);
      setShowImportOptions(false);
      goToBasics();
    } catch (error) {
      if (!controller.signal.aborted && maaSessionEpochRef.current === epoch) {
        setReviewError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      cleanup();
      if (maaSessionEpochRef.current === epoch) {
        setReviewBusy(false);
      }
    }
  }
  function applyRecommendedMaaChoices() {
    if (!maaReview) return;
    setMaaChoices(Object.fromEntries(maaReview.issues.map((issue) => {
      const inferred = issue.choices.findIndex((choice) => choice.label.includes("可能漏识别"));
      const fallback = issue.choices.reduce((best, choice, index) => choice.own && (!issue.choices[best].own || choice.elite > issue.choices[best].elite || (choice.elite === issue.choices[best].elite && choice.level > issue.choices[best].level)) ? index : best, 0);
      return [issue.index, inferred >= 0 ? inferred : fallback];
    })));
  }
  const [step, setStep] = useState<SetupStep>("box");
  const [stepDirection, setStepDirection] = useState(0);
  const [needsFacilityReview, setNeedsFacilityReview] = useState(false);
  const [showImportOptions, setShowImportOptions] = useState(false);
  const [showMaaPaste, setShowMaaPaste] = useState(false);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  const [openingConfigurationKey, setOpeningConfigurationKey] = useState(configurationKey);
  const wasOpenRef = useRef(false);
  const pendingExternalReviewRef = useRef(false);
  const boxPanelRef = useRef<HTMLDivElement>(null);
  const basicsPanelRef = useRef<HTMLDivElement>(null);
  const facilitiesPanelRef = useRef<HTMLDivElement>(null);
  const hasBox = Boolean(operbox?.length);
  const ownedCount = countOwned(operbox);
  const [rotationValid, setRotationValid] = useState(true);
  /** 顺序轮换「每班时长」输入框的原始文本；失焦时提交。 */
  const [shiftHoursDraft, setShiftHoursDraft] = useState<string | null>(null);
  /** 时间轴的总时长由各班之和决定，避免与滑块数量/时长脱节。 */
  const cycleHours = Math.max(
    1,
    Math.round(manualShiftDurations.reduce((sum, hours) => sum + hours, 0)) || 24,
  );
  /** 配置窗口允许的班次数范围：两种模式都是 2–4 班。 */
  const manualShiftCountLimit = MAX_MANUAL_SETUP_SHIFT_COUNT;
  const cycleIndex = Math.max(0, CYCLE_STEPS.indexOf(cycleHours as (typeof CYCLE_STEPS)[number]));
  const mustReviewFacilities = needsFacilityReview || !powerBudget.ok;
  const persistedDataLabel = fileName || sourceLabel(boxSource, en);
  const currentDataLabel = CLIENT_SKLAND_ENABLED && boxSource === "skland" && !sklandSnapshot
    ? (intl("setup_dialog.lastSyncedSklandData"))
    : en === "en" && persistedDataLabel === "243 全精二示例"
      ? "243 full E2 sample"
      : persistedDataLabel;
  const reducedMotion = useReducedMotion();

  /** 顺序轮换的「每班时长」：只有该模式下才有意义，时间轴模式自己管每班长短。 */
  const shiftHours = manualScheduleMode === "sequential" ? uniformManualShiftHours(manualShiftDurations) : null;
  /** 顺序轮换的周期 = 班次数 × 每班时长，必须落在 24/36/48；其他模式不校验。 */
  const sequentialCycleHours = shiftHours === null ? null : manualShiftDurations.length * shiftHours;
  const sequentialCycleValid = sequentialCycleHours === null
    || ALLOWED_CYCLE_HOURS.includes(sequentialCycleHours as (typeof ALLOWED_CYCLE_HOURS)[number]);
  /** 计算器模式看自动排班的换班方式，手动模式看手动班次的周期，两者互不影响。 */
  const scheduleConfigValid = mode === "manual" ? sequentialCycleValid : rotationValid;

  function updateManualShiftCount(count: number) {
    if (!onManualShiftDurationsChange) return;
    const next = resizeManualShiftDurations(manualShiftDurations, Math.min(count, manualShiftCountLimit));
    onManualShiftDurationsChange(manualScheduleMode === "period" ? snapManualShiftDurationsToHours(next) : next);
  }

  /** 顺序轮换：改班次数时保持每班时长不变，各处时长跟着班次数走。 */
  function updateSequentialShiftCount(count: number) {
    if (!onManualShiftDurationsChange || shiftHours === null) return;
    onManualShiftDurationsChange(manualShiftDurationsOf(Math.min(count, manualShiftCountLimit), shiftHours));
  }

  /** 时间轴模式切换总时长：按现有比例重新分配，保证总和等于新周期。 */
  function updateCycleHours(next: number) {
    if (!onManualShiftDurationsChange || next === cycleHours) return;
    const current: number[] = manualShiftDurations.length
      ? [...manualShiftDurations]
      : [...DEFAULT_MANUAL_SHIFT_DURATIONS];
    const total = current.reduce((sum: number, duration: number) => sum + duration, 0);
    // 每班至少 1 小时，余下的按原比例放大/缩小。
    const scaled: number[] = current.map((duration: number) => Math.max(1, Math.round(duration / total * next)));
    let delta = next - scaled.reduce((sum: number, duration: number) => sum + duration, 0);
    for (let index = 0; delta !== 0 && index < scaled.length * 4; index = (index + 1) % scaled.length) {
      if (delta > 0) { scaled[index] = scaled[index]! + 1; delta -= 1; }
      else if (scaled[index]! > 1) { scaled[index] = scaled[index]! - 1; delta += 1; }
    }
    onManualShiftDurationsChange(scaled);
  }

  function editShiftHours(raw: string) {
    setShiftHoursDraft(raw);
  }

  /** 失焦提交：非正整数按 1 处理，然后把所有班次改成同一时长。 */
  function commitShiftHours() {
    const draft = shiftHoursDraft;
    if (draft === null) return;
    setShiftHoursDraft(null);
    if (!onManualShiftDurationsChange) return;
    const parsed = Number.parseInt(draft, 10);
    const hours = Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
    if (hours === shiftHours) return;
    onManualShiftDurationsChange(manualShiftDurationsOf(manualShiftDurations.length, hours));
  }

  useEffect(() => {
    const prev = prevDialogContextRef.current;
    const contextChanged = prev.workingCopy !== workingCopy || prev.mode !== mode;
    const closed = !open && prev.open;
    prevDialogContextRef.current = { open, workingCopy, mode };
    if (!open || contextChanged || closed) {
      maaSessionEpochRef.current += 1;
      maaAbortControllerRef.current?.abort();
      maaAbortControllerRef.current = null;
      setMaaReview(null);
      setMaaChoices({});
      setReviewBusy(false);
      setReviewError(null);
      setClearConfirmOpen(false);
      setCloseConfirmOpen(false);
      setShiftHoursDraft(null);
      if (contextChanged || (closed && !openingSklandRef.current)) {
        pendingExternalReviewRef.current = false;
      }
      if (closed) openingSklandRef.current = false;
    }
  }, [mode, open, workingCopy]);

  useEffect(() => () => {
    maaSessionEpochRef.current += 1;
    maaAbortControllerRef.current?.abort();
    maaAbortControllerRef.current = null;
  }, []);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;
    setStep("box");
    setStepDirection(0);
    setNeedsFacilityReview(pendingExternalReviewRef.current);
    pendingExternalReviewRef.current = false;
    setShowImportOptions(!hasBox);
    setShowMaaPaste(false);
    setOpeningConfigurationKey(configurationKey);
  }, [configurationKey, hasBox, open]);

  const configurationChanged = open && openingConfigurationKey !== configurationKey;

  useEffect(() => {
    if (open && !hasBox) setShowImportOptions(true);
  }, [hasBox, open]);

  function focusPanel(ref: { current: HTMLDivElement | null }) {
    window.requestAnimationFrame(() => ref.current?.focus());
  }

  function moveToStep(nextStep: SetupStep) {
    setStepDirection(SETUP_STEP_ORDER.indexOf(nextStep) - SETUP_STEP_ORDER.indexOf(step));
    setStep(nextStep);
  }

  function goToBox() {
    moveToStep("box");
    focusPanel(boxPanelRef);
  }

  function goToBasics() {
    moveToStep("layout");
    focusPanel(basicsPanelRef);
  }

  function reviewFacilities() {
    moveToStep("facilities");
    setNeedsFacilityReview(false);
    focusPanel(facilitiesPanelRef);
  }

  async function importMaaFile(file: File, signal: AbortSignal) {
    if (!websiteSession) {
      onRequireWebsiteAccount();
      return;
    }
    const { epoch, controller, cleanup } = startMaaOperation(signal);
    try {
      if (!/\.xlsx?$/i.test(file.name)) {
        const text = await file.text();
        if (controller.signal.aborted || maaSessionEpochRef.current !== epoch) return;
        const reviewOutcome = await stageMaaReview(text, file.name, controller.signal, epoch);
        if (reviewOutcome !== "clean") return;
      }
      if (controller.signal.aborted || maaSessionEpochRef.current !== epoch) return;
      await onMaaFile(file, controller.signal);
      if (controller.signal.aborted || maaSessionEpochRef.current !== epoch) return;
      setMaaReview(null);
      setNeedsFacilityReview(true);
      setShowImportOptions(false);
      goToBasics();
    } finally {
      cleanup();
    }
  }

  async function importMaaPaste() {
    if (!websiteSession) {
      onRequireWebsiteAccount();
      return;
    }
    const { epoch, controller, cleanup } = startMaaOperation();
    try {
      const reviewOutcome = await stageMaaReview(maaPaste, "MAA-reviewed-box.json", controller.signal, epoch);
      if (reviewOutcome !== "clean") return;
      if (controller.signal.aborted || maaSessionEpochRef.current !== epoch) return;
      if (await onMaaPaste(controller.signal)) {
        if (controller.signal.aborted || maaSessionEpochRef.current !== epoch) return;
        setNeedsFacilityReview(true);
        setShowImportOptions(false);
        goToBasics();
      }
    } finally {
      cleanup();
    }
  }

  function applyManualBox(entries: OperBoxEntry[]) {
    if (!workingCopy && !websiteSession) {
      onRequireWebsiteAccount();
      return;
    }
    onManualBox(entries);
    setNeedsFacilityReview(true);
    setShowImportOptions(false);
    goToBasics();
  }

  function handlePresetSelect(nextPreset: PresetDef) {
    if (nextPreset.label !== preset.label) setNeedsFacilityReview(true);
    onPresetSelect(nextPreset);
  }

  async function handleLayoutFile(file: File, signal: AbortSignal) {
    await onLayoutFile(file, signal);
    setNeedsFacilityReview(true);
  }

  function handleOpenSkland() {
    if (!websiteSession) {
      onRequireWebsiteAccount();
      return;
    }
    openingSklandRef.current = true;
    pendingExternalReviewRef.current = true;
    onOpenSkland?.();
  }

  function handleUseSklandSnapshot() {
    if (!sklandSnapshot) return;
    onUseSklandSnapshot?.();
    setNeedsFacilityReview(true);
    setShowImportOptions(false);
    goToBasics();
  }

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => {
      if (!nextOpen && configurationChanged) {
        setCloseConfirmOpen(true);
        return;
      }
      onOpenChange(nextOpen);
    }}>
      <DialogContent fromSkeleton data-setup-dialog className="h-[min(720px,calc(100dvh-1rem))] max-w-[calc(100%-1rem)] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-[24px] p-0 sm:max-w-[min(960px,calc(100%-2rem))] sm:rounded-[32px]">
        <Tabs
          value={step === "facilities" ? "layout" : step}
          onValueChange={(value) => {
            if (value === "box") moveToStep("box");
            if (value === "layout" && hasBox) {
              moveToStep("layout");
            }
          }}
          className="contents"
        >
          <div data-setup-top className="px-4 pb-3 pt-4 sm:px-7 sm:pb-4 sm:pt-6">
            <div className="flex min-h-9 items-center gap-3 pr-12">
              <DialogTitle>{intl("setup_dialog.scheduleSettings")}</DialogTitle>
              {configurationChanged ? <span className="border border-amber-300 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-800">{intl("setup_dialog.modified")}</span> : null}
            </div>
            <WizardSteps
              steps={[
                { id: "box", label: intl("setup_dialog.operatorData") },
                { id: "layout", label: intl("setup_dialog.layout") },
                { id: "facilities", label: intl("setup_dialog.facilities") },
              ]}
              value={step}
              onValueChange={(value) => {
                if (value === "box") goToBox();
                if (value === "layout" && hasBox) goToBasics();
                if (value === "facilities" && hasBox) reviewFacilities();
              }}
              className="mt-3"
            />
          </div>

          <TabsContent value="box" className="min-h-0 overflow-hidden overscroll-contain">
            <ScrollArea className="h-full" viewportClassName="overflow-x-hidden">
              <motion.div
                key={`box-${step}`}
                ref={boxPanelRef}
                data-setup-box-content
                role="region"
                aria-label={intl("setup_dialog.operatorData")}
                tabIndex={-1}
                className="grid w-full min-w-0 grid-cols-1 gap-4 px-4 py-4 outline-none sm:px-7 sm:py-6"
                initial={reducedMotion ? false : { x: stepDirection * 28, opacity: 0 }}
                animate={{ x: 0, opacity: 1 }}
                transition={reducedMotion ? { duration: 0 } : PANEL_TRANSITION}
              >
                {hasBox ? (
                  <section className="setup-data-summary flex min-w-0 items-center justify-between gap-4 px-4 py-3.5" aria-labelledby="setup-current-data-title">
                    <div className="flex min-w-0 items-center gap-3">
                      <Database className="size-4 shrink-0 text-primary" aria-hidden="true" />
                      <div className="min-w-0">
                        <h3 id="setup-current-data-title" className="font-number truncate text-sm font-semibold">{currentDataLabel}</h3>
                        <p className="mt-0.5 truncate text-xs text-muted-foreground">
                          {intl.rich("setup_dialog.rich1", { element1: (chunks) => (<span className="font-number">{chunks}</span>), value2: () => (operbox?.length ?? 0), value3: () => (ownedCount) })}
                        </p>
                      </div>
                    </div>
                    <SetupActionButton
                      type="button"
                      className="shrink-0"
                      aria-expanded={showImportOptions}
                      aria-controls="setup-import-options"
                      onClick={() => setShowImportOptions((current) => !current)}
                    >
                      {showImportOptions ? (intl("setup_dialog.collapse")) : (intl("setup_dialog.change"))}
                    </SetupActionButton>
                  </section>
                ) : null}

                {showImportOptions ? (
                  <section id="setup-import-options" className="setup-config-panel p-4 sm:p-5" aria-labelledby="setup-import-title">
                    <h3 id="setup-import-title" className="sr-only">{intl("setup_dialog.chooseOperatorDataSource")}</h3>
                    <Tabs
                      value={!CLIENT_SKLAND_ENABLED && inputMode === "skland" ? "maa" : inputMode}
                      onValueChange={(value) => onInputModeChange(value as OperatorInputMode)}
                    >
                      <TabsList
                        className={`grid h-auto w-full rounded-[4px] ${CLIENT_SKLAND_ENABLED ? "grid-cols-3" : "grid-cols-2"} sm:w-auto`}
                        aria-label={intl("setup_dialog.operatorDataSource")}
                      >
                        {CLIENT_SKLAND_ENABLED ? <TabsTrigger value="skland" className="rounded-[4px]"><Database />{intl("setup_dialog.skland")}</TabsTrigger> : null}
                        <TabsTrigger value="maa" className="rounded-[4px]"><FileJson />MAA</TabsTrigger>
                        <TabsTrigger value="manual" className="rounded-[4px]"><ListChecks />{intl("setup_dialog.manual")}</TabsTrigger>
                      </TabsList>
                      {CLIENT_SKLAND_ENABLED ? <TabsContent value="skland" className="pt-4">
                        <div className="setup-import-action flex flex-wrap items-center justify-between gap-4 px-4 py-4">
                          <div className="min-w-0">
                            <strong className="block truncate text-sm">
                              {sklandSnapshot
                                ? sklandSnapshot.roles.find((role) => role.isDefault)?.nickname
                                  ?? sklandSnapshot.roles[0]?.nickname
                                  ?? (intl("setup_dialog.sklandSync"))
                                : (intl("setup_dialog.sklandSync"))}
                            </strong>
                            {sklandSnapshot ? (
                              <span className="mt-0.5 block text-xs text-muted-foreground">
                                <span className="font-number">{sklandSnapshot.operbox.length}</span> {intl("setup_dialog.operators")} · <span className="font-number">{formatSyncTime(sklandSnapshot.infrastructure.storeTs, en)}</span>
                              </span>
                            ) : !sklandConfigured && sklandDisabledReason ? (
                              <span className="mt-0.5 block text-xs text-muted-foreground">{sklandDisabledReason}</span>
                            ) : sklandBindingCount > 0 ? (
                              <span className="mt-0.5 block text-xs text-muted-foreground">{intl("setup_dialog.theWebsiteAccountIsLinkedThisBrowserNeedsAuthorization")}</span>
                            ) : null}
                          </div>
                          {sklandSnapshot && boxSource !== "skland" ? (
                            <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
                              <Button type="button" variant="ghost" className="h-11" onClick={handleOpenSkland}>
                                {intl("setup_dialog.syncAgain")}
                              </Button>
                              <Button type="button" className="h-11" onClick={handleUseSklandSnapshot}>
                                {intl("setup_dialog.useSklandData")}
                              </Button>
                            </div>
                          ) : (
                            <Button type="button" className="h-11 w-full sm:w-auto" onClick={handleOpenSkland}>
                              <ScanLine />{intl("setup_dialog.openSklandSync")}
                            </Button>
                          )}
                        </div>
                        {sklandSnapshot?.warnings.length ? (
                          <ul className="mt-3 grid gap-1 text-xs text-amber-700" role="status">
                            {sklandSnapshot.warnings.map((warning) => <li key={warning}>· {warning}</li>)}
                          </ul>
                        ) : null}
                      </TabsContent> : null}
                      <TabsContent value="maa" className="grid gap-3 pt-4">
                        <a
                          href="/help/beginner#maa-box-video"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex min-h-11 w-fit items-center gap-2 rounded-[4px] px-2 text-sm font-medium underline underline-offset-4 outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <Play className="size-4 shrink-0" aria-hidden="true" />
                          {uiText.text(en, "howToGetBoxJsonWithMaaVideo")}
                          <ExternalLink className="size-3.5 shrink-0" aria-hidden="true" />
                          <span className="sr-only">{uiText.text(en, "opensInANewTab")}</span>
                        </a>
                        {!websiteSession ? (
                          <Alert>
                            <AlertDescription className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                              <span>{intl("setup_dialog.maaImportRequiresAVerifiedWebsiteAccountTheFull")}</span>
                              <Button type="button" size="sm" className="min-h-11 shrink-0" onClick={onRequireWebsiteAccount}>
                                {intl("setup_dialog.signInToImport")}
                              </Button>
                            </AlertDescription>
                          </Alert>
                        ) : (
                          <>
                            <FileUploadDialog
                              title={intl("FileUpload.rosterTitle")}
                              description={intl("FileUpload.rosterDescription")}
                              extensions={[".json", ".xlsx", ".xls"]}
                              layer="nested"
                              successFocus={() => maaReviewRef.current ?? basicsPanelRef.current ?? false}
                              trigger={<SetupActionButton type="button" className="w-full"><Upload />{intl("components.uploadRosterJsonXlsx")}</SetupActionButton>}
                              onFiles={([file], signal) => importMaaFile(file, signal)}
                            >
                              <div className="flex flex-wrap gap-1.5 text-xs" role="list" aria-label={intl("components.supportedMaaJsonLanguages")}>
                                {messageRecord(en, "components_labels").map(language => <span key={language} role="listitem" className="rounded-full border border-border bg-muted/70 px-2 py-0.5">{language}</span>)}
                              </div>
                              <p className="text-xs leading-relaxed text-muted-foreground">{intl("components.dropAFileOrChooseOneNamesAreConverted")}</p>
                            </FileUploadDialog>
                            <Button
                              type="button"
                              variant="ghost"
                              className="min-h-11 w-fit"
                              aria-expanded={showMaaPaste}
                              aria-controls="setup-maa-paste"
                              onClick={() => setShowMaaPaste((current) => !current)}
                            >
                              {showMaaPaste ? (intl("setup_dialog.collapseJson")) : (intl("setup_dialog.pasteJson"))}
                            </Button>
                          </>
                        )}
                        {websiteSession && showMaaPaste ? (
                          <div id="setup-maa-paste" className="grid gap-2">
                            <Label htmlFor="setup-maa-json">{intl("setup_dialog.jsonContent")}</Label>
                            <Textarea
                              id="setup-maa-json"
                              value={maaPaste}
                              onChange={(event) => onMaaPasteChange(event.target.value)}
                              placeholder={intl("setup_dialog.pasteTheContentsOfArknightsOperboxExportJson")}
                              className="min-h-28 resize-y rounded-[4px] font-mono text-base sm:text-sm"
                              aria-invalid={Boolean(inputError)}
                              aria-describedby={inputError ? "setup-box-error" : undefined}
                            />
                            <SetupActionButton type="button" className="w-full" disabled={!maaPaste.trim()} onClick={() => void importMaaPaste()}>
                              {intl("setup_dialog.importJson")}
                            </SetupActionButton>
                          </div>
                        ) : null}
                      </TabsContent>
                      <TabsContent value="manual" className="grid min-w-0 grid-cols-1 gap-3 pt-4">
                        {!websiteSession ? (
                          <Alert>
                            <AlertDescription className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                              <span>{intl("setup_dialog.aManuallySelectedBoxIsPersonalDataAndRequires")}</span>
                              <Button type="button" size="sm" className="min-h-11 shrink-0" onClick={onRequireWebsiteAccount}>
                                {intl("setup_dialog.signInToContinue")}
                              </Button>
                            </AlertDescription>
                          </Alert>
                        ) : (
                          <Suspense fallback={<div className="grid min-h-40 place-items-center border border-dashed border-border text-sm text-muted-foreground">{intl("setup_dialog.loadingOperatorRoster")}</div>}>
                            <ManualOperboxPicker
                              compact
                              showProfessionFilter
                              operbox={operbox}
                              title={intl("setup_dialog.buildYourOperatorBox")}
                              description={null}
                              onApply={applyManualBox}
                            />
                          </Suspense>
                        )}
                      </TabsContent>
                    </Tabs>
                    {inputMode === "maa" && maaReview ? (
                      <section ref={maaReviewRef} tabIndex={-1} className="mt-3 grid gap-2.5 rounded-lg border border-amber-500/35 bg-amber-50/60 p-3 outline-none dark:bg-amber-950/15" aria-label={rawText.text(rawLocale, "reviewImportIssues")}>
                        <div className="flex items-baseline justify-between gap-3"><h3 className="font-semibold">{rawText.rich(rawLocale, "invalidTrainingEntriesFound", { part1: richValue((maaReview.issues.length)) })}</h3><span className="text-xs text-muted-foreground">{rawText.text(rawLocale, "chooseACorrection")}</span></div>
                        <p className="text-sm text-muted-foreground">{rawText.text(rawLocale, "importStartsOnlyAfterConfirmationCancelingPreservesYourCurrent")}</p>
                        <p className="text-xs text-muted-foreground">{rawText.text(rawLocale, "rarityIsMatchedAgainstOperatorDataAutomaticallyIncorrectRarity")}</p>
                        {maaReview.issues.map(issue => (
                          <fieldset key={issue.index} className="grid gap-2 rounded-md border bg-background p-2.5">
                            <legend className="px-1 text-sm font-semibold tracking-normal">{rawText.rich(rawLocale, "label", { part1: richValue((issue.name)), part2: richValue((issue.rarity)) })}</legend>
                            <p className="text-xs font-medium text-muted-foreground">{rawText.rich(rawLocale, "originalELvOutsideTheValidRange", { part1: richValue((String(issue.elite))), part2: richValue((String(issue.level))) })}</p>
                            <div className="flex flex-wrap gap-1.5" role="group" aria-label={rawText.text(rawLocale, "correctionFor", { name: issue.name })}>
                              {issue.choices.map((choice, index) => {
                                const selected = maaChoices[issue.index] === index;
                                const color = !choice.own || (choice.elite === 0 && choice.level === 1) ? "#71717A" : choice.elite === 2 ? "#FFD800" : choice.elite === 1 ? "#B8F03A" : "#22BBFF";
                                return (
                                  <Button
                                    key={index}
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    aria-pressed={selected}
                                    disabled={reviewBusy}
                                    onClick={() => setMaaChoices(current => ({ ...current, [issue.index]: index }))}
                                    style={selected ? { backgroundColor: color, borderColor: color } : undefined}
                                    className={`relative h-auto min-h-8 min-w-16 whitespace-normal rounded-[4px] px-2 py-1.5 focus-visible:ring-[#FFD501] focus-visible:ring-offset-2 ${selected ? (!choice.own ? "text-white" : "text-[#202020]") : "border-border bg-background text-muted-foreground hover:border-foreground/45 hover:bg-muted/60 hover:text-foreground"}`}
                                  >
                                    {choice.label}
                                  </Button>
                                );
                              })}
                            </div>
                          </fieldset>
                        ))}
                        {reviewError ? <p role="alert" className="text-sm text-destructive">{reviewError}</p> : null}
                        <div className="flex flex-wrap justify-between gap-2">
                          <SetupActionButton type="button" variant="outline" disabled={reviewBusy} onClick={applyRecommendedMaaChoices}>{rawText.text(rawLocale, "useAllRecommendedCorrections")}</SetupActionButton>
                          <div className="flex gap-2">
                          <SetupActionButton type="button" variant="outline" disabled={reviewBusy} onClick={() => setMaaReview(null)}>{rawText.text(rawLocale, "cancelImport")}</SetupActionButton>
                          <SetupActionButton type="button" disabled={reviewBusy || maaReview.issues.some(issue => maaChoices[issue.index] === undefined)} onClick={() => void confirmMaaReview()}>{reviewBusy ? rawText.text(rawLocale, "importing") : rawText.text(rawLocale, "confirmAndImport")}</SetupActionButton>
                          </div>
                        </div>
                      </section>
                    ) : null}
                    {inputError ? <p id="setup-box-error" className="mt-3 text-sm text-destructive" role="alert">{inputError}</p> : null}
                    {inputMode === "maa" && boxSource === "maa" && hasBox && !maaReview && !inputError ? (
                      <p className="mt-3 rounded-md border border-emerald-500/25 bg-emerald-500/5 px-3 py-2 text-sm text-emerald-700 dark:text-emerald-300" role="status">{rawText.rich(rawLocale, "importedOperatorsFromTheMaaRosterOwned", { part1: richValue((operbox?.length ?? 0)), part2: richValue((importedOwnedCount)) })}</p>
                    ) : null}
                  </section>
                ) : null}

                {storageNotice ? (
                  <Alert className="rounded-lg border-amber-200 bg-amber-50 text-amber-700" role="status">
                    <AlertDescription className="text-amber-700">
                      {storageNotice.message}（{storageNotice.code}）
                    </AlertDescription>
                  </Alert>
                ) : null}

                {!workingCopy ? <details className="setup-quiet-details">
                  <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">{intl("setup_dialog.dataManagement")}</summary>
                  <div className="flex flex-wrap items-center justify-between gap-3 py-3">
                    <span className="text-xs text-muted-foreground">{intl.rich("setup_dialog.rich2", { element1: (chunks) => (<span className="font-number">{chunks}</span>) })}</span>
                    <SetupActionButton type="button" variant="destructive" onClick={() => setClearConfirmOpen(true)}>
                      <Trash2 />{intl("setup_dialog.clearLocalData")}
                    </SetupActionButton>
                  </div>
                </details> : null}
              </motion.div>
            </ScrollArea>
          </TabsContent>

          <TabsContent value="layout" className="min-h-0 overflow-hidden overscroll-contain">
            <Tabs
              value={step === "facilities" ? "facilities" : "basics"}
              className="grid h-full min-h-0 grid-rows-[minmax(0,1fr)] gap-0"
            >
              <TabsContent value="basics" className="min-h-0 overflow-hidden">
                <ScrollArea className="h-full" viewportClassName="overflow-x-hidden">
                  <motion.div
                    key={`layout-${step}`}
                    ref={basicsPanelRef}
                    data-setup-layout-basics
                    role="region"
                    aria-label={mode === "manual" ? (intl("setup_dialog.layoutAndShifts")) : (intl("setup_dialog.layoutAndRotations"))}
                    tabIndex={-1}
                    className="grid gap-6 px-4 py-5 outline-none sm:px-7 sm:py-6"
                    initial={reducedMotion ? false : { x: stepDirection * 28, opacity: 0 }}
                    animate={{ x: 0, opacity: 1 }}
                    transition={reducedMotion ? { duration: 0 } : PANEL_TRANSITION}
                  >
                    <section className="grid gap-3" aria-labelledby="setup-preset-title">
                      <h3 id="setup-preset-title" className="text-sm font-semibold">{intl("setup_dialog.basePresets")}</h3>
                      <PresetSelector presets={presets} selected={preset} onSelect={handlePresetSelect} />
                    </section>

                    <div className="pt-1">
                      {mode === "manual" ? (
                        <section className="grid gap-4" aria-labelledby="manual-shift-settings-title" data-manual-shift-settings>
                          <div>
                            <h3 id="manual-shift-settings-title" className="text-sm font-semibold">{intl("setup_dialog.scheduleMode")}</h3>
                            <Tabs className="mt-2" value={manualScheduleMode} onValueChange={(value) => {
                              if (value === "sequential" || value === "period") onManualScheduleModeChange?.(value);
                            }}>
                              <TabsContent value="sequential" className="text-xs text-muted-foreground">{intl("setup_dialog.sequentialRotationDescription")} {intl("setup_dialog.shiftOrderOnly")}</TabsContent>
                              <TabsContent value="period" className="text-xs text-muted-foreground">{intl("setup_dialog.timeRangesDescription")} {intl("setup_dialog.consecutiveShiftTimes")} {intl("setup_dialog.timelineHint")}</TabsContent>
                              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3" data-manual-mode-toolbar>
                                <TabsList aria-label={intl("setup_dialog.scheduleMode")} className="max-w-full shrink-0 max-sm:w-full">
                                  <TabsTrigger value="sequential" className="max-sm:px-2">{intl("setup_dialog.sequentialRotation")}</TabsTrigger>
                                  <TabsTrigger value="period" className="max-sm:px-2">{intl("setup_dialog.timeRanges")}</TabsTrigger>
                                </TabsList>
                                <div className="ml-auto flex flex-wrap items-center justify-end gap-x-4 gap-y-2" data-manual-shift-controls>
                                  <SetupStepper
                                    label={intl("setup_dialog.shifts")}
                                    value={manualShiftDurations.length}
                                    decreaseLabel={intl("setup_dialog.removeOneShift")}
                                    increaseLabel={intl("setup_dialog.addOneShift")}
                                    decreaseDisabled={!onManualShiftDurationsChange || manualShiftDurations.length <= MIN_MANUAL_SETUP_SHIFT_COUNT}
                                    increaseDisabled={!onManualShiftDurationsChange || manualShiftDurations.length >= manualShiftCountLimit}
                                    onDecrease={() => (manualScheduleMode === "sequential" ? updateSequentialShiftCount : updateManualShiftCount)(manualShiftDurations.length - 1)}
                                    onIncrease={() => (manualScheduleMode === "sequential" ? updateSequentialShiftCount : updateManualShiftCount)(manualShiftDurations.length + 1)}
                                  />
                                  {/* 每班时长只属于顺序轮换：时间轴模式自己调每班长短。 */}
                                  {shiftHours !== null ? (
                                    <label className="flex items-center gap-2">
                                      <span className="whitespace-nowrap text-xs text-muted-foreground">
                                        {intl("setup_dialog.shiftHours")}
                                      </span>
                                      <Input
                                        type="number"
                                        inputMode="numeric"
                                        min={1}
                                        step={1}
                                        className="font-number h-10 w-20 bg-background"
                                        value={shiftHoursDraft ?? String(shiftHours)}
                                        aria-label={intl("setup_dialog.shiftHours")}
                                        disabled={!onManualShiftDurationsChange}
                                        onChange={(event) => editShiftHours(event.target.value)}
                                        onBlur={commitShiftHours}
                                      />
                                    </label>
                                  ) : null}
                                  {manualScheduleMode === "period" ? <ManualShiftStartStepper startTime={manualShiftStartTime} onStartTimeChange={onManualShiftStartTimeChange} /> : null}
                                  {/* 时间轴模式：总时长三档，时间轴跟着伸缩。 */}
                                  {manualScheduleMode === "period" ? (
                                    <div className="flex items-center gap-2" role="group" aria-label={intl("setup_dialog.cycleHours")}>
                                      <span className="text-xs text-muted-foreground">{intl("setup_dialog.cycleHours")}</span>
                                      <SetupStepper
                                        label={intl("setup_dialog.cycleHours")}
                                        value={cycleHours}
                                        decreaseLabel={intl("setup_dialog.shorterCycle")}
                                        increaseLabel={intl("setup_dialog.longerCycle")}
                                        decreaseDisabled={!onManualShiftDurationsChange || cycleIndex <= 0}
                                        increaseDisabled={!onManualShiftDurationsChange || cycleIndex >= CYCLE_STEPS.length - 1}
                                        onDecrease={() => updateCycleHours(CYCLE_STEPS[Math.max(0, cycleIndex - 1)]!)}
                                        onIncrease={() => updateCycleHours(CYCLE_STEPS[Math.min(CYCLE_STEPS.length - 1, cycleIndex + 1)]!)}
                                        hideLabel
                                      />
                                    </div>
                                  ) : null}
                                </div>
                              </div>
                              {manualScheduleMode === "period" ? <ManualShiftTimeline
                                durations={manualShiftDurations}
                                startTime={manualShiftStartTime}
                                cycleHours={cycleHours}
                                onDurationsChange={onManualShiftDurationsChange}
                              /> : null}
                              {/* 与自动排班一致：设置区就地提示，完成页再给一次总结。 */}
                              {!sequentialCycleValid ? (
                                <p className="text-xs text-destructive" role="alert" data-manual-cycle-invalid>
                                  {intl("setup_dialog.rotationCycleInvalid", { allowed: ALLOWED_CYCLE_HOURS.join(" / ") })}
                                </p>
                              ) : null}
                            </Tabs>
                          </div>
                        </section>
                      ) : <RotationSettings
                        value={rotationProfile}
                        onChange={onRotationProfileChange}
                        custom={customRotation}
                        onCustomChange={onCustomRotationChange}
                        onValidityChange={setRotationValid}
                      />}
                    </div>

                    <div className="border-t border-border/70 pt-5">
                      <FiammettaSettings
                        enabled={fiammettaEnabled}
                        operbox={operbox}
                        rotation={rotationProfile === "auto" || rotationProfile.startsWith(AUTO_ROTATION_PREFIX)
                          ? "auto"
                          : isRotationProfile(rotationProfile)
                            ? rotationProfile
                            : DEFAULT_ROTATION_PROFILE}
                        onEnabledChange={onFiammettaEnabledChange}
                        mode={mode}
                      />
                    </div>

                    {!(rotationProfile === "auto" || rotationProfile.startsWith(AUTO_ROTATION_PREFIX)) ? (
                      <div className="border-t border-border/70 pt-5">
                        <SupportCombinationsSettings
                          enabled={supportCombinationsEnabled}
                          onEnabledChange={onSupportCombinationsEnabledChange}
                        />
                      </div>
                    ) : null}

                    <details className="setup-quiet-details pt-1">
                      <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">{intl("setup_dialog.advancedTools")}</summary>
                      <div className="grid gap-2 py-3 sm:grid-cols-2">
                        <FileUploadDialog
                          title={intl("setup_dialog.importLayout")}
                          description={intl("FileUpload.layoutDescription")}
                          extensions={[".json"]}
                          layer="nested"
                          trigger={<SetupActionButton type="button" className="w-full"><Upload />{intl("setup_dialog.importLayout")}</SetupActionButton>}
                          onFiles={([file], signal) => handleLayoutFile(file, signal)}
                        />
                        <SetupActionButton type="button" className="w-full" onClick={onDownloadLayout}>
                          <FileJson />{intl("setup_dialog.exportLayout")}
                        </SetupActionButton>
                        {resultClearWarningDismissed ? (
                          <Button type="button" variant="ghost" className="min-h-11 w-fit" onClick={onRestoreResultClearWarning}>
                            {intl("setup_dialog.restoreChangeWarning")}
                          </Button>
                        ) : null}
                      </div>
                    </details>
                    {inputError ? <p id="setup-layout-error" className="text-sm text-destructive" role="alert">{inputError}</p> : null}
                  </motion.div>
                </ScrollArea>
              </TabsContent>

              <TabsContent value="facilities" className="min-h-0 overflow-hidden">
                <ScrollArea className="h-full" viewportClassName="overflow-x-hidden">
                  <motion.div
                    key={`facilities-${step}`}
                    ref={facilitiesPanelRef}
                    data-setup-facilities
                    role="region"
                    aria-label={intl("setup_dialog.facilitySettings")}
                    tabIndex={-1}
                    className="px-4 py-5 outline-none sm:px-7 sm:py-6"
                    initial={reducedMotion ? false : { x: stepDirection * 28, opacity: 0 }}
                    animate={{ x: 0, opacity: 1 }}
                    transition={reducedMotion ? { duration: 0 } : PANEL_TRANSITION}
                  >
                    {mode === "manual" ? (
                      <div className="mb-4 grid gap-2" data-manual-product-shift-tabs>
                        <h3 className="text-sm font-semibold">{intl("setup_dialog.shifts")}</h3>
                        <Tabs value={String(manualProductShift)} onValueChange={(value) => setManualProductShift(Number(value))}>
                          <TabsList className="flex w-full flex-wrap justify-start" aria-label={intl("setup_dialog.shifts")}>
                            {Array.from({ length: manualDraft?.shifts.length ?? manualShiftDurations.length }, (_, index) => (
                              <TabsTrigger key={index} value={String(index)} className="min-w-16">
                                {intl("setup_dialog.shift", { value1: index + 1 })}
                              </TabsTrigger>
                            ))}
                          </TabsList>
                        </Tabs>
                      </div>
                    ) : null}
                    <LayoutEditor
                      layout={manualFacilityLayout}
                      onFactoryRecipeChange={(roomId, recipe) => {
                        if (mode === "manual" && onManualProductChange) onManualProductChange(manualProductShift, roomId, { factory: { recipe } });
                        else onFactoryRecipeChange(roomId, recipe);
                      }}
                      onTradeOrderChange={(roomId, order) => {
                        if (mode === "manual" && onManualProductChange) onManualProductChange(manualProductShift, roomId, { trade: { order } });
                        else onTradeOrderChange(roomId, order);
                      }}
                      onRoomLevelChange={onRoomLevelChange}
                      recyclingRoomLevel={recyclingRoomLevel}
                          />
                    {inputError ? <p className="mt-3 text-sm text-destructive" role="alert">{inputError}</p> : null}
                  </motion.div>
                </ScrollArea>
              </TabsContent>
            </Tabs>
          </TabsContent>
        </Tabs>

        <footer data-setup-footer className="setup-dialog-footer flex w-full min-w-0 flex-nowrap items-center justify-end gap-1.5 px-4 pb-4 pt-2 sm:gap-2 sm:px-7 sm:pb-7 sm:pt-3">
          {step === "box" ? (
            <>
              <Button className="max-sm:min-w-16 sm:min-w-[88px]" size="dialog" type="button" variant="ghost" onClick={onSkip}>{intl("setup_dialog.later")}</Button>
              <Button
                size="dialog"
                type="button"
                disabled={!hasBox || (showImportOptions && inputMode === "manual")}
                onClick={goToBasics}
              >
                {showImportOptions && inputMode === "manual"
                  ? (intl("setup_dialog.applySelectionFirst"))
                  : (intl("setup_dialog.continue"))}
              </Button>
            </>
          ) : step === "layout" ? (
            <>
              <Button className="max-sm:min-w-16 sm:min-w-[88px]" size="dialog" type="button" variant="ghost" onClick={goToBox}>{intl("setup_dialog.back")}</Button>
              <Button size="dialog" type="button" onClick={reviewFacilities}>
                {mustReviewFacilities ? (intl("setup_dialog.reviewFacilities")) : (intl("setup_dialog.continue"))}
              </Button>
            </>
          ) : (
            <>
              <span
                className={`mr-auto grid min-w-0 gap-0.5 text-left text-xs tabular-nums sm:text-sm ${!scheduleConfigValid || !powerBudget.ok ? "text-red-600" : "text-emerald-700"}`}
                role="status"
              >
                {/* 时长与电力各自独立提示，两者都不满足时同时显示。 */}
                {/* 两种模式共用同一句提示：周期只允许 24 / 36 / 48 小时。 */}
                {(mode === "manual" ? !sequentialCycleValid : !rotationValid) ? (
                  <span>{intl("setup_dialog.rotationCycleInvalid", { allowed: ALLOWED_CYCLE_HOURS.join(" / ") })}</span>
                ) : null}
                {!powerBudget.ok ? (
                  <span className="truncate">
                    <span className="sm:hidden">{intl("setup_dialog.short", { value1: powerBudget.consumed - powerBudget.generated })}</span>
                    <span className="max-sm:hidden">
                      {intl("setup_dialog.powerShortfall", { value1: powerBudget.consumed - powerBudget.generated, consumed: powerBudget.consumed, generated: powerBudget.generated })}
                    </span>
                  </span>
                ) : null}
                {scheduleConfigValid && powerBudget.ok ? (
                  <span className="truncate">
                    <span className="sm:hidden">{intl("setup_dialog.powerOk")}</span>
                    <span className="max-sm:hidden">
                      {intl("setup_dialog.powerOk2", { consumed: powerBudget.consumed, generated: powerBudget.generated })}
                    </span>
                  </span>
                ) : null}
              </span>
              <Button className="max-sm:min-w-16 sm:min-w-[88px]" size="dialog" type="button" variant="ghost" onClick={goToBasics}>{intl("setup_dialog.back")}</Button>
              <Button className="shrink-0" size="dialog" type="button" disabled={!powerBudget.ok || !scheduleConfigValid} onClick={onFinish}><Check />{intl("setup_dialog.done")}</Button>
            </>
          )}
        </footer>
      </DialogContent>

      <Dialog open={clearConfirmOpen} onOpenChange={setClearConfirmOpen}>
        <DialogContent layer="nested" className="max-w-[min(460px,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle>{intl("setup_dialog.clearLocalData2")}</DialogTitle>
            <DialogDescription>
              {localize_setup_dialog.text(en, "additional1", { choice2: ((CLIENT_SKLAND_ENABLED) ? ("yes") : ("no")) })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button className="max-sm:min-w-16 sm:min-w-[88px]" type="button" size="dialog" variant="ghost" onClick={() => setClearConfirmOpen(false)}>{intl("setup_dialog.keepData")}</Button>
            <Button
              type="button"
              size="dialog"
              variant="destructive"
              onClick={() => {
                onClearLocalData();
                setClearConfirmOpen(false);
              }}
            >
              {intl("setup_dialog.clearLocalData")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={closeConfirmOpen} onOpenChange={setCloseConfirmOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{intl("setup_dialog.closeScheduleSettings")}</DialogTitle>
            <DialogDescription>{intl("setup_dialog.changesAreSavedLocallyGenerateTheScheduleAgainTo")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setCloseConfirmOpen(false)}>{intl("setup_dialog.keepEditing")}</Button>
            <Button type="button" onClick={() => { setCloseConfirmOpen(false); onOpenChange(false); }}>{intl("setup_dialog.closeSettings")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Dialog>
  );
}
