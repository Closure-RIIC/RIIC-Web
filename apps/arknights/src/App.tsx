"use client";


import { validateLayoutJson } from "@riic/arknights-domain/layout-validation";
import { lazyWithMessages } from "@/i18n/features-client";
import { useLocale as useRawLocale } from "use-intl";
import { createLocalizer as createRawLocalizer } from "@riic/arknights-domain/i18n/localize";
import type RawMessages from "../messages/zh-CN/AK_Raw_App.json";
const rawText = createRawLocalizer<typeof RawMessages>("AK_Raw_App");
import type { AppLocale } from "@riic/contracts/locale";
import { withDefaultDormAutofill } from "./automatic-dorm-defaults";
import { localize as localize_App } from "./i18n/helpers/App.ts";
import { useTranslations, useLocale } from "use-intl";

import { Link } from "@tanstack/react-router";
import { useRenderedPathname, useRouter, useSearchParams } from "@/navigation";
import {
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";

import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { useAccountCloudWorkspace } from "account-cloud-workspace-bridge";
import { AppSidebar } from "@/components/layout/AppSidebar";
import { OnboardingChecklist } from "@/components/onboarding/OnboardingChecklist";
import { FilingLinks } from "@/components/layout/FilingLinks";
import { AppTopBar, SklandAccountControl } from "@/components/layout/AppTopBar";
import { WorkbenchDock } from "@/components/layout/WorkbenchDock";
import { DotDistortionBackground } from "@/components/layout/DotDistortionBackground";
import { AppMotionProvider } from "@/components/MotionProvider";
import { PrimaryPageTransition } from "@/components/layout/PrimaryPageTransition";
import { SetupDialogSkeleton } from "@/components/setup/SetupDialogSkeleton";
import { WebsiteAccountDialogLoading } from "@/components/auth/WebsiteAccountDialogLoading";
import { ACCOUNT_SIGN_IN_EVENT, accountDialogRequest, type AccountSignInDetail } from "@riic/shell/account-sign-in";
import { LiveActivity, usePlanActivity, type Activity } from "@/components/ui/live-activity";
import { TooltipProvider } from "@/components/ui/tooltip";
import { trackTelemetry } from "@/lib/telemetry-dispatch";
import { WorkbenchContext } from "@/workbench-context";
import { useFeatureAccess } from "@/components/workbench/FeatureAccessProvider";
import { workbenchHref, workbenchPageFromPathname, type AppPage } from "@/workbench-routes";
import { setTrainingPlannerHandoff, type TrainingPlannerHandoff } from "@/training-planner-store";
import { useWebsiteSession } from "@/website-session";
import { usePlanTask } from "@/hooks/use-plan-task";
import { useAgentHistory } from "@/hooks/use-agent-history";
import { useAgentRuntime } from "@/components/agent/AgentRuntimeProvider";
import type { SklandTrainingSyncOptions } from "@/hooks/use-skland-training-sync";
import type { TrainingSyncSnapshot } from "@/components/workbench/SklandTrainingSyncBridge";

import {
  ApiClientError,
  computePlan,
  deleteAllSklandAccountData,
  deleteSklandAccount,
  exportSchedule,
  getHealth,
  getSampleOperbox,
  getSklandAccounts,
  isRetryablePlanTaskError,
  refreshSklandStatus,
  submitPlanTask,
  saveFeedback,
  selectSklandRole,
  toDisplayError,
} from "./api";
import type {
  ContractScheduleModel,
  ContractShiftSlotAssignment,
  ScheduleExportRequest,
} from "@riic/contracts/solver-http";
import {
  buildBlueprint,
  computePowerBudget,
  FactoryRecipe,
  normalizeRecycleRoomInLayout,
  PRESETS,
  TradeOrder,
  updateFactoryRecipe,
  updateRoomLevel,
  updateTradeOrder,
} from "@riic/arknights-domain/blueprint";
import {
  ONBOARDING_COMPLETED_VALUE,
  ONBOARDING_DISMISSED_VALUE,
  ONBOARDING_FINISHED_VALUE,
  ONBOARDING_OPENED_STORAGE_KEY,
  ONBOARDING_VISITS_STORAGE_KEY,
  ONBOARDING_VISIT_PAGES,
  ONBOARDING_TASK_COUNT,
  ONBOARDING_STORAGE_KEY,
  resolveOnboardingPreference,
  onboardingStepStatuses,
  parseOnboardingVisits,
  shouldShowAnonymousSampleTrial,
  type OnboardingPreference,
  type OnboardingVisitPage,
} from "./onboarding";
import { normalizeOperboxEntries } from "@riic/arknights-domain/operbox-normalization";
import { AGENT_BROADCAST_CHANNEL, consumeAgentArtifactHandoff, isAgentArtifactHandoff, receiveAgentArtifactMessage, type AgentArtifactHandoff } from "./agent-artifact-bridge";
import { sameAgentPageContext, type AgentPageContext } from "./agent-page-context-shared";
import { upgradeSimulationBoxSource } from "./upgrade-simulation";
import {
  DEFAULT_MANUAL_SHIFT_DURATIONS,
  DEFAULT_MANUAL_SHIFT_START_TIME,
  MANUAL_SCHEDULE_STORAGE_KEY,
  MOOD_STORAGE_KEY,
} from "./manual-schedule-config";
import {
  canonicalJsonStringify,
  manualScheduleDraftContentEqual,
  scheduleModelToExportShifts,
  type ManualScheduleDraft,
  type ManualScheduleMode,
} from "./manual-schedule";
import type { SchedulePosterDocument } from "./schedule-poster-document";
import { POSTER_HANDOFF_KEY } from "./schedule-poster-storage";
import {
  beginManualEvaluation,
  canCommitManualEvaluation,
  createManualEvaluationGuard,
  invalidateManualEvaluation,
  syncManualEvaluationContext,
  type ManualPlanResult,
} from "./manual-plan-result";
import {
  clearManualEvaluationCache,
  hasViewableLocalManualContent,
  persistManualEvaluationCache,
} from "./manual-evaluation-cache";
import { DEFAULT_USER_SETTINGS, loadUserSettings, persistUserSettings, USER_SETTINGS_CHANGED_EVENT, type UserSettings } from "./user-settings";
import { effectiveFiammettaSetting, resolvePlanPresentationLayout } from "@riic/arknights-domain/plan-presentation";
import {
  applyLocalLayoutPatch,
  clearLocalProductData,
  loadPersistedSession,
  persistSession,
  resolveRestoredSessionAssets,
  RESULT_CLEAR_WARNING_DISMISSED_KEY,
} from "@riic/arknights-domain/persistence";
import type { RoomRow } from "./schedule";
import {
  ALLOWED_CYCLE_HOURS,
  DEFAULT_CUSTOM_ROTATION,
  customRotationFromKey,
  decodeRotationKey,
  decodeSubmittableRotationKey,
  encodeRotationKey,
  isCustomRotationKey,
  resolveCompletedPlanRotationKey,
  resolveRestoredRotationKey,
  toRotationTiming,
  validateCustomRotation,
  DEFAULT_ROTATION_PROFILE,
  isRotationProfile,
  rotationDurations,
} from "@riic/arknights-domain/rotation-settings";
import type { CustomRotation } from "@riic/arknights-domain/rotation-settings";
import { MOTION_DURATION } from "./motion";
import { emptySklandBindingSummary } from "@riic/arknights-domain/skland-binding-state";
import { createSklandRestoreGuard } from "./skland-restore-guard";
import {
  BaseBlueprint,
  BoxSource,
  BlueprintRoom,
  DisplayError,
  FeedbackData,
  FeedbackKind,
  OperBoxEntry,
  PublicPlanData,
  PresetDef,
  RotationProfile,
  RotationTiming,
  RoomProduct,
  SavedPlanData,
  ShiftComparison,
  SklandAccountSummary,
  SklandBindingSummary,
  SklandSessionData,
  SklandScheduleSnapshot,
  SklandStatusSnapshot,
} from "@riic/arknights-domain/types";

type ScheduleDisplayOverride = {
  roomSlots?: Record<number, Record<string, ContractShiftSlotAssignment[]>>;
  droneTargets?: Record<number, string | null>;
};

const SCHEDULE_DISPLAY_OVERRIDES_STORAGE_KEY = "aic-schedule-display-overrides-v1";

function readScheduleDisplayOverrides(): Record<string, ScheduleDisplayOverride> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.sessionStorage.getItem(SCHEDULE_DISPLAY_OVERRIDES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, ScheduleDisplayOverride>)
      : {};
  } catch {
    return {};
  }
}

function writeScheduleDisplayOverrides(value: Readonly<Record<string, ScheduleDisplayOverride>>) {
  if (typeof window === "undefined") return;
  try {
    if (Object.keys(value).length === 0) {
      window.sessionStorage.removeItem(SCHEDULE_DISPLAY_OVERRIDES_STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(SCHEDULE_DISPLAY_OVERRIDES_STORAGE_KEY, JSON.stringify(value));
    }
  } catch {
    // Ignore sessionStorage quota or availability errors.
  }
}

const CLIENT_SKLAND_ENABLED = process.env.APP_CLIENT_SKLAND_ENABLED === "1";
const CLIENT_ACCOUNT_CLOUD_SYNC_ENABLED = process.env.APP_CLIENT_ACCOUNT_CLOUD_SYNC_ENABLED === "1";
const WEBSITE_AUTH_FOCUS_RETURN_DELAY_MS = Math.ceil(MOTION_DURATION.fast * 1_000) + 50;

function bindingSummaryFromSession(session: Pick<SklandSessionData, "accounts" | "bindingCount" | "bindingSummary">): SklandBindingSummary {
  if (session.bindingSummary) return session.bindingSummary;
  const totalCount = Number.isFinite(session.bindingCount) ? session.bindingCount : session.accounts.length;
  const activeCount = session.accounts.length > 0 ? Math.min(totalCount, session.accounts.length) : totalCount;
  const expiries = session.accounts.map((account) => account.credentialExpiresAt).filter(Number.isFinite);
  return {
    totalCount,
    activeCount,
    renewalDueCount: Math.max(0, totalCount - activeCount),
    nextExpiresAt: expiries.length ? Math.min(...expiries) : null,
    latestExpiredAt: null,
  };
}

const loadWebsiteAccountDialog = () => import("@/components/auth/WebsiteAccountDialog");
const loadSetupDialog = () => import("./setup-dialog");
const loadComponents = () => import("./components");
const SklandTrainingSyncBridge = lazyWithMessages(() => import("@/components/workbench/SklandTrainingSyncBridge"), "apps/arknights/src/components/workbench/SklandTrainingSyncBridge.tsx");
const AgentFloatingWidget = lazyWithMessages(() => import("@/components/agent/AgentFloatingWidget").then((module) => ({ default: module.AgentFloatingWidget })), "apps/arknights/src/components/agent/AgentFloatingWidget.tsx");
const ReleaseAnnouncement = lazyWithMessages(() => import("@/components/changelog/ReleaseAnnouncement").then((module) => ({
  default: module.ReleaseAnnouncement,
})), "apps/arknights/src/components/changelog/ReleaseAnnouncement.tsx");

const WebsiteAccountDialog = lazyWithMessages(() => loadWebsiteAccountDialog().then((module) => ({
  default: module.WebsiteAccountDialog,
})), "apps/arknights/src/components/auth/WebsiteAccountDialog.tsx");
const SetupDialog = lazyWithMessages(() => loadSetupDialog().then((module) => ({ default: module.SetupDialog })), "apps/arknights/src/setup-dialog.tsx");
const IssueNoteModal = lazyWithMessages(() => import("@/components/ScheduleFeedbackDialogs").then((module) => ({ default: module.IssueNoteModal })), "apps/arknights/src/components/ScheduleFeedbackDialogs.tsx");
const ProductChangeConfirmModal = lazyWithMessages(() => import("@/components/ScheduleFeedbackDialogs").then((module) => ({
  default: module.ProductChangeConfirmModal,
})), "apps/arknights/src/components/ScheduleFeedbackDialogs.tsx");
const ManualDraftReplaceDialog = lazyWithMessages(() => import("@/components/ManualDraftReplaceDialog").then((module) => ({
  default: module.ManualDraftReplaceDialog,
})), "apps/arknights/src/components/ManualDraftReplaceDialog.tsx");
type ProductChange =
  | { type: "factory"; roomId: string; recipe: FactoryRecipe }
  | { type: "trade"; roomId: string; order: TradeOrder };
type WebsiteAuthIntent = "account" | "billing" | "manual" | "manual-edit" | "run" | "setup" | "skland" | "upgrade" | "mastery";
type PendingPosterResume = {
  returnHref: string;
  targetKey: string;
  documentToken: number;
  document: SchedulePosterDocument;
  box: OperBoxEntry[];
  layout: BaseBlueprint;
  draft: ManualScheduleDraft;
  shiftDurations: number[];
  shiftStartTime: string;
  scheduleMode: ManualScheduleMode;
  fiammettaEnabled: boolean;
};

type SklandFullRestoreResult =
  | { session: SklandSessionData; error?: never }
  | { session?: never; error: unknown };

function layoutWithProductChange(layout: BaseBlueprint, change: ProductChange): BaseBlueprint {
  return change.type === "factory"
    ? updateFactoryRecipe(layout, change.roomId, change.recipe)
    : updateTradeOrder(layout, change.roomId, change.order);
}

function displayError(
  code: DisplayError["code"],
  message: string,
  retryable = false,
  extra?: { diagnosticId?: string; requestId?: string },
): DisplayError {
  return {
    code,
    message,
    retryable,
    ...(extra?.diagnosticId ? { diagnosticId: extra.diagnosticId } : {}),
    ...(extra?.requestId ? { requestId: extra.requestId } : {}),
  };
}

function resolvePreset(value: PresetDef | undefined): PresetDef {
  return PRESETS.find((preset) => preset.label === value?.label) ?? PRESETS[0];
}

function parseLayoutJson(value: unknown): BaseBlueprint | null {
  if (!value || typeof value !== "object") return null;
  const layout = value as Partial<BaseBlueprint>;
  if (typeof layout.template !== "string" || !Array.isArray(layout.rooms) || !layout.scenario || typeof layout.scenario !== "object") {
    return null;
  }
  const rooms = layout.rooms.map((room) => {
    if (!room || typeof room !== "object" || typeof room.id !== "string" || typeof room.kind !== "string") return null;
    const level = Number((room as BlueprintRoom).level);
    const maxLevel = (room as BlueprintRoom).kind === "control_center" || (room as BlueprintRoom).kind === "dormitory" ? 5 : 3;
    if (!Number.isInteger(level) || level < 1 || level > maxLevel) return null;
    return { ...room, level } as BlueprintRoom;
  });
  if (rooms.some((room) => room === null) || !rooms.some((room) => room?.kind === "control_center")) return null;
  return normalizeRecycleRoomInLayout({
    ...layout, template: layout.template, drone_cap: Number(layout.drone_cap ?? 0),
    scenario: layout.scenario, rooms: rooms as BlueprintRoom[],
  });
}

function layoutValidationError(layout: BaseBlueprint, en: AppLocale = "zh-CN"): string | null {
  if (!layout.rooms.some((room) => room.kind === "control_center")) return localize_App.text(en, "theLayoutMustIncludeAControlCenter");
  const invalid = layout.rooms.find((room) => {
    const maxLevel = room.kind === "control_center" || room.kind === "dormitory" ? 5 : 3;
    return !Number.isInteger(room.level) || room.level < 1 || room.level > maxLevel;
  });
  if (!invalid) return null;
  const maxLevel = invalid.kind === "control_center" || invalid.kind === "dormitory" ? 5 : 3;
  return localize_App.text(en, "sFacilityLevelMustBeBetween1And", { id: invalid.id, maxLevel: maxLevel });
}

function restoreEditableProducts(baseLayout: BaseBlueprint, cachedLayout: BaseBlueprint | undefined): BaseBlueprint {
  if (!cachedLayout) return baseLayout;

  const cachedRooms = new Map(cachedLayout.rooms.map((room) => [room.id, room]));
  return {
    ...baseLayout,
    rooms: baseLayout.rooms.map((room) => {
      const cachedRoom = cachedRooms.get(room.id);
      if (room.kind === "factory" && cachedRoom?.kind === "factory" && cachedRoom.product && "factory" in cachedRoom.product) {
        return {
          ...room,
          level: Number.isFinite(cachedRoom.level) ? cachedRoom.level : room.level,
          product: { factory: { recipe: cachedRoom.product.factory.recipe } },
        };
      }
      if (
        room.kind === "trade_post" &&
        cachedRoom?.kind === "trade_post" &&
        cachedRoom.product &&
        "trade" in cachedRoom.product
      ) {
        return {
          ...room,
          level: Number.isFinite(cachedRoom.level) ? cachedRoom.level : room.level,
          product: { trade: { order: cachedRoom.product.trade.order } },
        };
      }
      return { ...room, level: typeof cachedRoom?.level === "number" ? cachedRoom.level : room.level };
    }),
  };
}

function mergeSklandLayout(current: BaseBlueprint, suggestion: BaseBlueprint): BaseBlueprint {
  return {
    ...suggestion,
    drone_cap: current.drone_cap,
    scenario: structuredClone(current.scenario),
  };
}

function WorkbenchAppContent({ children }: { children: ReactNode }) {
  const rawLocale = useRawLocale();
  const intl = useTranslations();
  const locale = useLocale();
  // Language changes update copy without reloading or overwriting in-progress work.
  const languageEffectRef = useRef({ locale, intl });
  useEffect(() => { languageEffectRef.current = { locale, intl }; }, [locale, intl]);
  const pathname = useRenderedPathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const page = workbenchPageFromPathname(pathname);
  const { data: websiteSession, isPending: websiteSessionPending, refetch: refetchWebsiteSession } = useWebsiteSession();
  const { agent: agentAllowed } = useFeatureAccess();
  const { store: agentHistoryStore } = useAgentHistory();
  const agentRuntime = useAgentRuntime();
  const defaultPreset = PRESETS[0];
  const defaultLayout = buildBlueprint(defaultPreset);
  const hasRenderedCalculator = useRef(false);
  const planClickAtRef = useRef<number | null>(null);
  const websiteAuthReturnFocusRef = useRef<HTMLElement | null>(null);
  const websiteAuthIntentRef = useRef<WebsiteAuthIntent | null>(null);
  const [masteryPickerRequested, setMasteryPickerRequested] = useState(false);
  const websiteIntentContinuationRef = useRef<(intent: WebsiteAuthIntent) => void>(() => undefined);
  const websiteAuthFocusReturnTimerRef = useRef<number | null>(null);
  const [websiteAuthReloadKey, setWebsiteAuthReloadKey] = useState(0);
  const [websiteAuthDialogOpen, setWebsiteAuthDialogOpen] = useState(false);
  const [websiteAuthResetToken, setWebsiteAuthResetToken] = useState<string>();
  const [websiteAuthDialogMounted, setWebsiteAuthDialogMounted] = useState(false);
  const [hasRestoredSession, setHasRestoredSession] = useState(false);
  const restoredLocalSession = useRef(false);
  const [onboardingPreference, setOnboardingPreference] = useState<OnboardingPreference>("active");
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [onboardingVisits, setOnboardingVisits] = useState<OnboardingVisitPage[]>([]);
  const onboardingEntryChecked = useRef(false);
  const [userSettings, setUserSettings] = useState<UserSettings>(DEFAULT_USER_SETTINGS);
  useEffect(() => {
    if (!userSettings.loadEnglishResources || languageEffectRef.current.locale === "zh-CN") return;
    // Legacy setting now controls optional preloading, never language availability.
    void import("./i18n/messages").then(({ loadMessages }) => loadMessages(languageEffectRef.current.locale, ["ArknightsGameData"])).catch(() => {});
  }, [userSettings.loadEnglishResources]);
  const [floatingAgentMinimized, setFloatingAgentMinimized] = useState(false);
  const floatingAgentEnabled = hasRestoredSession && agentAllowed && userSettings.showFloatingAgent;
  const showFloatingAgent = floatingAgentEnabled && page !== "agent" && page !== "account" && page !== "gacha";
  const showWorkbenchDock = page === "calculator" || showFloatingAgent;
  const personalManualEvalGuardRef = useRef(createManualEvaluationGuard());
  const lastPersonalEvalRevisionRef = useRef(0);
  const invalidatePersonalManualEval = useCallback(() => {
    invalidateManualEvaluation(personalManualEvalGuardRef.current, { bumpContextRevision: true });
    lastPersonalEvalRevisionRef.current = personalManualEvalGuardRef.current.contextRevision;
    setManualEvaluationPending(false);
  }, []);
  const [preset, setPreset] = useState<PresetDef>(defaultPreset);
  const [layout, setLayoutState] = useState<BaseBlueprint>(defaultLayout);
  const setLayout = useCallback<Dispatch<SetStateAction<BaseBlueprint>>>((nextLayout) => {
    invalidatePersonalManualEval();
    setLayoutState(nextLayout);
  }, [invalidatePersonalManualEval]);
  const powerBudget = useMemo(() => computePowerBudget(layout), [layout]);
  const [operbox, setOperboxState] = useState<OperBoxEntry[] | null>(null);
  const currentOperboxRef = useRef<OperBoxEntry[] | null>(operbox);
  const setOperbox = useCallback<Dispatch<SetStateAction<OperBoxEntry[] | null>>>((nextOperbox) => {
    invalidatePersonalManualEval();
    const resolvedOperbox = typeof nextOperbox === "function"
      ? nextOperbox(currentOperboxRef.current)
      : nextOperbox;
    currentOperboxRef.current = resolvedOperbox;
    setOperboxState(resolvedOperbox);
  }, [invalidatePersonalManualEval]);
  const [fileName, setFileName] = useState<string | null>(null);
  const [boxSource, setBoxSourceState] = useState<BoxSource>("sample");
  const currentBoxSourceRef = useRef<BoxSource>(boxSource);
  const setBoxSource = useCallback<Dispatch<SetStateAction<BoxSource>>>((nextSource) => {
    const resolvedSource = typeof nextSource === "function"
      ? nextSource(currentBoxSourceRef.current)
      : nextSource;
    currentBoxSourceRef.current = resolvedSource;
    setBoxSourceState(resolvedSource);
  }, []);
  const [layoutDirty, setLayoutDirtyState] = useState(false);
  const currentLayoutDirtyRef = useRef(layoutDirty);
  const setLayoutDirty = useCallback<Dispatch<SetStateAction<boolean>>>((nextDirty) => {
    const resolvedDirty = typeof nextDirty === "function"
      ? nextDirty(currentLayoutDirtyRef.current)
      : nextDirty;
    currentLayoutDirtyRef.current = resolvedDirty;
    setLayoutDirtyState(resolvedDirty);
  }, []);
  const [layoutSource, setLayoutSource] = useState<"local" | "skland">("local");
  const [localLayoutBackup, setLocalLayoutBackup] = useState<BaseBlueprint | null>(null);
  /**
   * 换班方式的唯一状态：named profile（`abc_12_6_6`）或自定义编码
   * （`custom_zb_16_8`）。渲染时解析，发请求前解码。
   */
  const [rotationKey, setRotationKey] = useState<string>(DEFAULT_ROTATION_PROFILE);
  /** 受控组合主动补挂件；对应求解器 support_combinations_enable。 */
  const [supportCombinationsEnabled, setSupportCombinationsEnabled] = useState(false);
  const [fiammettaEnabled, setFiammettaEnabled] = useState(false);
  const [manualFiammettaEnabled, setManualFiammettaEnabledState] = useState(false);
  const [manualShiftDurations, setManualShiftDurationsState] = useState<number[]>([...DEFAULT_MANUAL_SHIFT_DURATIONS]);
  const [manualShiftStartTime, setManualShiftStartTimeState] = useState(DEFAULT_MANUAL_SHIFT_START_TIME);
  const [manualScheduleMode, setManualScheduleModeState] = useState<ManualScheduleMode>("sequential");
  const setManualFiammettaEnabled = useCallback<Dispatch<SetStateAction<boolean>>>((next) => {
    invalidatePersonalManualEval();
    setManualFiammettaEnabledState(next);
  }, [invalidatePersonalManualEval]);
  const setManualShiftDurations = useCallback<Dispatch<SetStateAction<number[]>>>((next) => {
    invalidatePersonalManualEval();
    setManualShiftDurationsState(next);
  }, [invalidatePersonalManualEval]);
  const setManualShiftStartTime = useCallback<Dispatch<SetStateAction<string>>>((next) => {
    invalidatePersonalManualEval();
    setManualShiftStartTimeState(next);
  }, [invalidatePersonalManualEval]);
  const setManualScheduleMode = useCallback<Dispatch<SetStateAction<ManualScheduleMode>>>((next) => {
    invalidatePersonalManualEval();
    setManualScheduleModeState(next);
  }, [invalidatePersonalManualEval]);
  const [manualDraftHandoff, setManualDraftHandoff] = useState<ManualScheduleDraft | null>(null);
  const [manualDraftSnapshot, setManualDraftSnapshot] = useState<ManualScheduleDraft | null>(null);
  const [manualProductChangeRequest, setManualProductChangeRequest] = useState<{
    shiftIndex: number;
    roomId: string;
    product: RoomProduct;
    token: number;
    target: "personal" | "poster";
    posterEpoch?: number;
  } | null>(null);
  const manualProductChangeToken = useRef(0);
  const [manualPosterBox, setManualPosterBox] = useState<OperBoxEntry[] | null>(null);
  const [manualPosterLayout, setManualPosterLayout] = useState<BaseBlueprint | null>(null);
  const [manualPosterDraftSnapshot, setManualPosterDraftSnapshot] = useState<ManualScheduleDraft | null>(null);
  const [manualPosterShiftDurations, setManualPosterShiftDurations] = useState<number[] | null>(null);
  const [manualPosterShiftStartTime, setManualPosterShiftStartTime] = useState<string | null>(null);
  const [manualPosterScheduleMode, setManualPosterScheduleMode] = useState<ManualScheduleMode | null>(null);
  const [manualPosterFiammettaEnabled, setManualPosterFiammettaEnabled] = useState<boolean | null>(null);
  const manualPosterDocumentRef = useRef<SchedulePosterDocument | null>(null);
  const pendingPosterResumeRef = useRef<PendingPosterResume | null>(null);
  const posterWorkingCopyActiveRef = useRef(false);
  const posterWorkingCopyEpochRef = useRef(0);
  const [manualPosterSessionEpoch, setManualPosterSessionEpoch] = useState(0);
  const posterImportAbortRef = useRef<AbortController | null>(null);
  const personalMaaAbortRef = useRef<AbortController | null>(null);
  const posterContextRevisionRef = useRef(0);
  const posterEvalInvalidatorsRef = useRef(new Set<() => void>());
  const bumpPosterContextRevision = useCallback(() => {
    posterContextRevisionRef.current += 1;
    for (const invalidate of posterEvalInvalidatorsRef.current) {
      invalidate();
    }
  }, []);
  const setManualPosterLayoutGuarded = useCallback<Dispatch<SetStateAction<BaseBlueprint | null>>>((next) => {
    bumpPosterContextRevision();
    setManualPosterLayout(next);
  }, [bumpPosterContextRevision]);
  const setManualPosterShiftDurationsGuarded = useCallback<Dispatch<SetStateAction<number[] | null>>>((next) => {
    bumpPosterContextRevision();
    setManualPosterShiftDurations(next);
  }, [bumpPosterContextRevision]);
  const setManualPosterShiftStartTimeGuarded = useCallback<Dispatch<SetStateAction<string | null>>>((next) => {
    bumpPosterContextRevision();
    setManualPosterShiftStartTime(next);
  }, [bumpPosterContextRevision]);
  const setManualPosterScheduleModeGuarded = useCallback<Dispatch<SetStateAction<ManualScheduleMode | null>>>((next) => {
    bumpPosterContextRevision();
    setManualPosterScheduleMode(next);
  }, [bumpPosterContextRevision]);
  const setManualPosterFiammettaEnabledGuarded = useCallback<Dispatch<SetStateAction<boolean | null>>>((next) => {
    bumpPosterContextRevision();
    setManualPosterFiammettaEnabled(next);
  }, [bumpPosterContextRevision]);
  const getPosterContextRevision = useCallback(() => posterContextRevisionRef.current, []);
  const registerPosterEvalInvalidator = useCallback((listener: () => void) => {
    posterEvalInvalidatorsRef.current.add(listener);
    return () => {
      posterEvalInvalidatorsRef.current.delete(listener);
    };
  }, []);
  const handlePosterWorkingDocumentChange = useCallback((nextDocument: SchedulePosterDocument | null) => {
    manualPosterDocumentRef.current = nextDocument;
  }, []);
  const peekPendingPosterResume = useCallback((targetKey: string) => {
    const pending = pendingPosterResumeRef.current;
    return Boolean(pending && pending.targetKey === targetKey);
  }, []);
  const consumePendingPosterResume = useCallback((targetKey: string) => {
    const pending = pendingPosterResumeRef.current;
    if (!pending) return null;
    pendingPosterResumeRef.current = null;
    return pending.targetKey === targetKey ? pending : null;
  }, []);
  const handlePosterWorkingBoxChange = useCallback((nextBox: OperBoxEntry[] | null) => {
    posterWorkingCopyEpochRef.current += 1;
    setManualPosterSessionEpoch(posterWorkingCopyEpochRef.current);
    posterImportAbortRef.current?.abort();
    posterImportAbortRef.current = null;
    posterWorkingCopyActiveRef.current = nextBox !== null;
    bumpPosterContextRevision();
    setManualPosterBox(nextBox);
    if (nextBox === null) {
      setManualProductChangeRequest((current) => current?.target === "poster" ? null : current);
    }
  }, [bumpPosterContextRevision]);
  const [manualPlanResult, setManualPlanResult] = useState<ManualPlanResult | null>(null);
  const [manualAgentPageContext, setManualAgentPageContext] = useState<AgentPageContext | null>(null);
  const [accountHealthAgentPageContext, setAccountHealthAgentPageContext] = useState<AgentPageContext | null>(null);
  const [trainingPlannerAgentPageContext, setTrainingPlannerAgentPageContext] = useState<AgentPageContext | null>(null);
  const [manualEvaluationPending, setManualEvaluationPending] = useState(false);
  const prevPersonalManualDraftRef = useRef<ManualScheduleDraft | null>(null);
  const handleManualDraftChange = useCallback((nextDraft: ManualScheduleDraft) => {
    setManualDraftSnapshot(nextDraft);
    if (
      prevPersonalManualDraftRef.current !== null
      && !manualScheduleDraftContentEqual(prevPersonalManualDraftRef.current, nextDraft)
    ) {
      invalidatePersonalManualEval();
    }
    prevPersonalManualDraftRef.current = nextDraft;
  }, [invalidatePersonalManualEval]);
  const [pendingManualDraftReplacement, setPendingManualDraftReplacement] = useState<ManualScheduleDraft | null>(null);
  const [pendingManualReplaceLegacy, setPendingManualReplaceLegacy] = useState(false);
  const [inputMode, setInputMode] = useState<"skland" | "maa" | "manual">(CLIENT_SKLAND_ENABLED ? "skland" : "maa");
  const [maaPaste, setMaaPaste] = useState("");
  const [sklandScheduleSnapshot, setSklandScheduleSnapshot] = useState<SklandScheduleSnapshot | null>(null);
  const [sklandStatusSnapshot, setSklandStatusSnapshot] = useState<SklandStatusSnapshot | null>(null);
  const [sklandStatusReloadKey, setSklandStatusReloadKey] = useState(0);
  const [sklandAccounts, setSklandAccounts] = useState<SklandAccountSummary[]>([]);
  const [sklandActiveAccountId, setSklandActiveAccountId] = useState<string | null>(null);
  const [sklandBindingSummary, setSklandBindingSummary] = useState<SklandBindingSummary>(emptySklandBindingSummary);
  const [sklandConfigured, setSklandConfigured] = useState(false);
  const [sklandDisabledReason, setSklandDisabledReason] = useState<string | null>(null);
  const [sklandSessionLoading, setSklandSessionLoading] = useState(false);
  const [sklandError, setSklandError] = useState<DisplayError | null>(null);
  const [sklandBusy, setSklandBusy] = useState(false);
  const [setupOpen, setSetupOpenState] = useState(false);
  const setupOpenRef = useRef(setupOpen);
  const setSetupOpen = useCallback<Dispatch<SetStateAction<boolean>>>((next) => {
    const resolved = typeof next === "function" ? next(setupOpenRef.current) : next;
    setupOpenRef.current = resolved;
    setSetupOpenState(resolved);
  }, []);
  const [upgradeSimulationOpen, setUpgradeSimulationOpen] = useState(false);
  const [setupMode, setSetupMode] = useState<"calculator" | "manual">("calculator");
  const [setupMounted, setSetupMounted] = useState(false);
  const [issueModalMounted, setIssueModalMounted] = useState(false);
  const [productModalMounted, setProductModalMounted] = useState(false);
  const initialLayoutForRestore = useRef(defaultLayout);
  const initialBoxSource = useRef(boxSource);
  const initialOperbox = useRef(operbox);
  const initialLayoutSource = useRef<"local" | "skland">("local");
  const initialLocalLayoutBackup = useRef<BaseBlueprint | null>(null);
  const skipNextPersistence = useRef(false);
  const hadPersistedSession = useRef(false);
  const statusLoadingRequestRef = useRef<{ accountId: string; token: number } | null>(null);
  const statusLoadingTokenRef = useRef(0);
  const sklandRestoreGuard = useRef(createSklandRestoreGuard());
  const posterDocumentTokenRef = useRef(0);
  const posterSklandSyncEpochRef = useRef(0);
  const posterSklandSyncRef = useRef<{ returnHref: string; syncEpoch: number; targetKey: string; documentToken: number } | null>(null);
  const [posterSklandSyncActive, setPosterSklandSyncActive] = useState(false);
  const posterSklandPendingNavigationRef = useRef<"setup" | "calculator" | null>(null);
  const [posterSklandLeaving, setPosterSklandLeaving] = useState(false);
  const posterSklandSessionOnlyRef = useRef(false);
  const sklandMutationEpochRef = useRef(0);
  const sklandRoleSwitchInFlightEpochRef = useRef<number | null>(null);
  const posterOwnedSklandMutationRef = useRef(false);
  const [sklandSnapshotStale, setSklandSnapshotStale] = useState(false);
  const sklandSnapshotStaleRef = useRef(false);
  const updateSklandSnapshotStale = useCallback((next: boolean) => {
    sklandSnapshotStaleRef.current = next;
    setSklandSnapshotStale(next);
  }, []);
  const reopenPosterSetupOnMountRef = useRef(false);
  const prevAppPageRef = useRef<AppPage>(page);
  const sklandFullRestore = useRef<{
    generation: number;
    reloadKey: number;
    fromPosterSync: boolean;
    result: Promise<SklandFullRestoreResult>;
  } | null>(null);
  const sklandFullRestorePending = useRef(false);
  const [inputError, setInputError] = useState<string | null>(null);
  const [inputErrorCode, setInputErrorCode] = useState<DisplayError["code"]>("AIC-BOX-1101");
  const [sampleLoading, setSampleLoading] = useState(false);
  const sampleTrialInFlightRef = useRef(false);
  const [canonicalResult, setCanonicalResult] = useState<PublicPlanData | null>(null);
  const canonicalResultRef = useRef<PublicPlanData | null>(null);
  const workspaceMutationEpochRef = useRef(0);
  const [comparisonBaseline, setComparisonBaseline] = useState<PublicPlanData | null>(null);
  const [scheduleDisplayOverrides, setScheduleDisplayOverrides] = useState<Record<string, ScheduleDisplayOverride>>({});
  const [agentArtifactNotice, setAgentArtifactNotice] = useState<AgentArtifactHandoff | null>(null);
  const [agentArtifactLoading, setAgentArtifactLoading] = useState(false);
  const [agentArtifactApplied, setAgentArtifactApplied] = useState<{ preset: string } | null>(null);
  const [agentArtifactError, setAgentArtifactError] = useState(false);
  const [manualDroneShifts, setManualDroneShifts] = useState<Record<number, boolean>>({});
  const [scheduleVariant, setScheduleVariant] = useState<"baseline" | "trial">("baseline");
  const [loading, setLoading] = useState(false);
  const [planSubmissionSeq, setPlanSubmissionSeq] = useState(0);
  const [progressionAdjustmentActivity, setProgressionAdjustmentActivity] = useState<{
    active: boolean;
    loading: boolean;
    completed: boolean;
    error: DisplayError | null;
    schedule?: ContractScheduleModel;
  }>({
    active: false,
    loading: false,
    completed: false,
    error: null,
  });
  const [cliReady, setCliReady] = useState(false);
  const [taskQueueEnabled, setTaskQueueEnabled] = useState(false);
  const [apiError, setApiError] = useState<DisplayError | null>(null);
  const [planRetryCountdown, setPlanRetryCountdown] = useState(0);
  const planRetryTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [storageNotice, setStorageNotice] = useState<DisplayError | null>(null);
  const [activeShift, setActiveShift] = useState(0);
  const [issueDraftKind, setIssueDraftKind] = useState<FeedbackKind>("room_issue");
  const [issueDraftRow, setIssueDraftRow] = useState<RoomRow | null>(null);
  const [issueDraftNote, setIssueDraftNote] = useState("");
  const [issueOpen, setIssueOpen] = useState(false);
  const [feedbackSaving, setFeedbackSaving] = useState(false);
  const [feedbackResult, setFeedbackResult] = useState<FeedbackData | null>(null);
  const [resultClearNotice, setResultClearNotice] = useState<string | null>(null);
  const [resultClearWarningDismissed, setResultClearWarningDismissed] = useState(false);
  const [pendingProductChange, setPendingProductChange] = useState<ProductChange | null>(null);

  function clearPlanRetryCooldown() {
    if (planRetryTimerRef.current) {
      clearInterval(planRetryTimerRef.current);
      planRetryTimerRef.current = null;
    }
    setPlanRetryCountdown(0);
  }

  function startPlanRetryCooldown(seconds: number) {
    clearPlanRetryCooldown();
    setPlanRetryCountdown(Math.max(1, Math.ceil(seconds)));
    planRetryTimerRef.current = setInterval(() => {
      setPlanRetryCountdown((current) => {
        if (current <= 1) {
          if (planRetryTimerRef.current) clearInterval(planRetryTimerRef.current);
          planRetryTimerRef.current = null;
          return 0;
        }
        return current - 1;
      });
    }, 1_000);
  }

  useEffect(() => () => {
    if (planRetryTimerRef.current) clearInterval(planRetryTimerRef.current);
    personalMaaAbortRef.current?.abort();
    personalMaaAbortRef.current = null;
  }, []);

  useEffect(() => {
    setUserSettings(loadUserSettings(window.localStorage));
  }, []);

  function presentPlanResult(
    source: PublicPlanData | null,
    overrides: Readonly<Record<string, ScheduleDisplayOverride>>,
  ): PublicPlanData | null {
    if (!source) return null;
    const override = overrides[source.diagnosticId];
    if (!override) return withDefaultDormAutofill(source);
    const nextSchedule = structuredClone(source.schedule);
    if (override.roomSlots) {
      for (const [shiftIndexKey, roomMap] of Object.entries(override.roomSlots)) {
        const shift = nextSchedule.shifts[Number(shiftIndexKey)];
        if (!shift) continue;
        for (const [roomId, slots] of Object.entries(roomMap)) {
          const room = shift.rooms.find((candidate) => candidate.room_id === roomId);
          if (room) room.slots = structuredClone(slots);
        }
      }
    }
    if (override.droneTargets) {
      for (const [shiftIndexKey, droneTargetRoomId] of Object.entries(override.droneTargets)) {
        const shift = nextSchedule.shifts[Number(shiftIndexKey)];
        if (!shift) continue;
        shift.events = {
          ...(shift.events ?? {}),
          drone_target_room_id: droneTargetRoomId,
        };
      }
    }
    return withDefaultDormAutofill({ ...source, schedule: nextSchedule });
  }

  function commitCanonicalResult(
    next: PublicPlanData | null,
    options?: { baseline?: PublicPlanData | null; variant?: "baseline" | "trial"; preserveOverrides?: boolean },
  ) {
    canonicalResultRef.current = next;
    setCanonicalResult(next);
    setComparisonBaseline(options?.baseline ?? null);
    setScheduleVariant(options?.variant ?? "baseline");
    if (!options?.preserveOverrides) {
      setScheduleDisplayOverrides({});
      writeScheduleDisplayOverrides({});
      setManualDroneShifts({});
    }
  }

  const applyCloudResult = useCallback<Dispatch<SetStateAction<PublicPlanData | null>>>((next) => {
    workspaceMutationEpochRef.current += 1;
    const resolved = typeof next === "function" ? next(canonicalResultRef.current) : next;
    canonicalResultRef.current = resolved;
    setCanonicalResult(resolved);
    setComparisonBaseline(null);
    setScheduleVariant("baseline");
    const restoredOverride = resolved?.diagnosticId
      ? readScheduleDisplayOverrides()[resolved.diagnosticId]
      : undefined;
    const nextOverrides = resolved?.diagnosticId && restoredOverride
      ? { [resolved.diagnosticId]: restoredOverride }
      : {};
    setScheduleDisplayOverrides(nextOverrides);
    writeScheduleDisplayOverrides(nextOverrides);
    setManualDroneShifts(
      restoredOverride?.droneTargets
        ? Object.fromEntries(Object.keys(restoredOverride.droneTargets).map((key) => [Number(key), true]))
        : {},
    );
  }, []);

  const planTaskMessages = useMemo(() => ({
    legacyRecalculationRequired: intl("App.legacyResultRecalculationRequired"),
    noResult: intl("App.planTaskNoResult"),
    taskAlreadyRunning: intl("App.planTaskAlreadyRunning"),
    cancelled: intl("App.planTaskCancelled"),
    cancelPending: intl("App.planTaskCancelPending"),
  }), [intl]);

  const planTask = usePlanTask({
    messages: planTaskMessages,
    onDone: (rawResult, meta) => {
      agentRuntime.flush();
      agentHistoryStore.startNew();
      workspaceMutationEpochRef.current += 1;
      setCliReady(true);
      setActiveShift(0);
      const autoHours = rawResult.schedule.rotation_mode === "auto_rotation"
        ? rawResult.schedule.auto_metadata?.timing?.shift_hours
        : undefined;
      setRotationKey((current) => resolveCompletedPlanRotationKey({
        submittedRotationKey: meta?.submittedRotationKey,
        currentRotationKey: current,
        autoShiftHours: autoHours,
      }));
      commitCanonicalResult(rawResult);
      setLoading(false);
      if (currentBoxSourceRef.current !== "sample") completeOnboarding();
      setLayout((current) => resolvePlanPresentationLayout(current, rawResult));
      trackTelemetry({ type: "interaction", name: "plan_response", page: "calculator" });
      trackTelemetry({
        type: "performance",
        name: "plan_result",
        page: "calculator",
        durationMs: typeof rawResult.durationMs === "number" ? rawResult.durationMs : undefined,
      });
    },
    onLegacyRecalculationRequired: () => {
      setLoading(false);
      commitCanonicalResult(null);
      setActiveShift(0);
      setResultClearNotice(languageEffectRef.current.intl("App.legacyResultRecalculationRequired"));
    },
    onFailed: (message, detail) => {
      setLoading(false);
      const code = detail?.errorCode ?? "AIC-PLAN-3004";
      setApiError(displayError(
        code,
        message,
        isRetryablePlanTaskError(code, message),
        detail?.diagnosticId ? { diagnosticId: detail.diagnosticId } : undefined,
      ));
    },
  });
  const progressionAdjustmentTask = usePlanTask({
    // 调整练度依赖尚未同步的本地 BOX，刷新后缺少上下文，不能冒充普通排班恢复。
    storageKey: null,
    messages: planTaskMessages,
    onDone: () => undefined,
    onFailed: () => undefined,
  });

  useEffect(() => {
    if (planTask.status === "cancelled") setLoading(false);
  }, [planTask.status]);
  // loading 完全由任务状态推导：提交、刷新恢复、取消都会同步驱动界面。
  useEffect(() => {
    setLoading(Boolean(planTask.taskId));
  }, [planTask.taskId]);

  const displayCanonical = useMemo(
    () => presentPlanResult(canonicalResult, scheduleDisplayOverrides),
    [canonicalResult, scheduleDisplayOverrides],
  );
  const displayBaseline = useMemo(
    () => presentPlanResult(comparisonBaseline, scheduleDisplayOverrides),
    [comparisonBaseline, scheduleDisplayOverrides],
  );
  // 调整练度试算原子晋升为当前权威结果，原方案仅保留在内存用于切换对比。
  const scheduleResult = scheduleVariant === "baseline" && displayBaseline
    ? displayBaseline
    : displayCanonical;
  const activeShiftModel = scheduleResult?.schedule.shifts?.[activeShift];
  const [baseRows, setBaseRows] = useState<RoomRow[]>([]);
  useEffect(() => {
    let cancelled = false;
    void import("./schedule").then(({ shiftToRows }) => {
      if (!cancelled) setBaseRows(shiftToRows(activeShiftModel, layout));
    });
    return () => { cancelled = true; };
  }, [activeShiftModel, layout]);
  const [presentedRows, setPresentedRows] = useState<{ source: RoomRow[]; rows: RoomRow[] } | null>(null);
  useEffect(() => {
    if (!baseRows.some((row) => row.operatorSlots.length > 0)) {
      setPresentedRows(null);
      return;
    }

    let cancelled = false;
    void import("./schedule-presentation")
      .then(({ addOperatorPresentations }) => {
        if (!cancelled) setPresentedRows({ source: baseRows, rows: addOperatorPresentations(baseRows) });
      })
      .catch(() => {
        if (!cancelled) setPresentedRows(null);
      });
    return () => { cancelled = true; };
  }, [baseRows]);
  const rows = presentedRows?.source === baseRows ? presentedRows.rows : baseRows;
  const automaticAgentContextInput = useMemo(() => ({ layout, result: displayCanonical, scheduleResult, activeShift, rows }), [activeShift, displayCanonical, layout, rows, scheduleResult]);
  const publishAgentPageContext = useCallback((sourcePage: AgentPageContext["page"], context: AgentPageContext | null) => {
    if (page !== sourcePage) return;
    if (sourcePage === "manual") setManualAgentPageContext((current) => sameAgentPageContext(current, context) ? current : context);
    if (sourcePage === "account-health") setAccountHealthAgentPageContext((current) => sameAgentPageContext(current, context) ? current : context);
    if (sourcePage === "training-planner") setTrainingPlannerAgentPageContext((current) => sameAgentPageContext(current, context) ? current : context);
  }, [page]);
  const publishManualAgentPageContext = useCallback((context: AgentPageContext | null) => {
    publishAgentPageContext("manual", context);
  }, [publishAgentPageContext]);
  /** 菲亚和遥测使用 named profile，自定义时退回默认 profile。 */
  const activeRotationProfile: RotationProfile = isRotationProfile(rotationKey) ? rotationKey : DEFAULT_ROTATION_PROFILE;
  /** 从 key 解析出的自定义时长；named profile 时为默认值（不参与请求）。 */
  const customRotation: CustomRotation = customRotationFromKey(rotationKey) ?? DEFAULT_CUSTOM_ROTATION;
  /** 云同步只保存 named profile。 */
  const applyCloudRotationProfile = useCallback<Dispatch<SetStateAction<RotationProfile>>>((value) => {
    setRotationKey((current) => {
      const profile = isRotationProfile(current) ? current : DEFAULT_ROTATION_PROFILE;
      return typeof value === "function" ? value(profile) : value;
    });
  }, []);
  const effectiveFiammettaEnabled = effectiveFiammettaSetting(operbox, activeRotationProfile, fiammettaEnabled);
  /** 发给求解器的 rotation：named profile、自动轮换或 v7/v8 拓扑对象；时长不合法时为 null。 */
  const resolvedRotation = (() => {
    const timing = decodeRotationKey(rotationKey);
    if (!timing) return null;
    if (typeof timing === "string") return timing;
    if (timing.topology === "auto") {
      return timing.shift_hours.length === 2
        && timing.shift_hours.every((hour) => Number.isFinite(hour) && hour >= 1 / 60)
        ? timing
        : null;
    }
    const custom = customRotationFromKey(rotationKey);
    return custom && validateCustomRotation(custom) ? null : timing;
  })();
  const effectiveManualFiammettaEnabled = Boolean(
    manualFiammettaEnabled && operbox?.some((operator) => operator.own && operator.name === "菲亚梅塔")
  );
  const effectiveManualPosterFiammettaEnabled = Boolean(
    manualPosterFiammettaEnabled && manualPosterBox?.some((operator) => operator.own && operator.name === "菲亚梅塔")
  );
  const setupConfigurationKey = useMemo(() => JSON.stringify({
    layout,
    rotationKey,
    customRotation,
    fiammettaEnabled,
  }), [customRotation, fiammettaEnabled, layout, rotationKey]);
  const isManualPosterSetup = setupMode === "manual" && Boolean(manualPosterBox);
  const manualPosterConfigurationKey = useMemo(() => (
    isManualPosterSetup
      ? JSON.stringify({
          layout: manualPosterLayout,
          manualScheduleMode: manualPosterScheduleMode ?? "sequential",
          manualShiftStartTime: manualPosterShiftStartTime ?? DEFAULT_MANUAL_SHIFT_START_TIME,
          manualShiftDurations: manualPosterShiftDurations ?? DEFAULT_MANUAL_SHIFT_DURATIONS,
          fiammettaEnabled: effectiveManualPosterFiammettaEnabled,
        })
      : null
  ), [
    effectiveManualPosterFiammettaEnabled,
    isManualPosterSetup,
    manualPosterLayout,
    manualPosterScheduleMode,
    manualPosterShiftDurations,
    manualPosterShiftStartTime,
  ]);
  const [closestComparison, setClosestComparison] = useState<ShiftComparison | null>(null);
  useEffect(() => {
    const schedule = scheduleResult?.schedule;
    const infrastructure = sklandScheduleSnapshot?.infrastructure;
    if (!CLIENT_SKLAND_ENABLED || !schedule || !infrastructure) {
      setClosestComparison(null);
      return;
    }

    let cancelled = false;
    setClosestComparison(null);
    void import("./skland").then(({ closestShift, compareShifts }) => {
      if (!cancelled) setClosestComparison(closestShift(compareShifts(schedule, infrastructure)));
    });
    return () => { cancelled = true; };
  }, [scheduleResult?.schedule, sklandScheduleSnapshot?.infrastructure]);
  const sklandLayoutMatches = useMemo(() => {
    if (!CLIENT_SKLAND_ENABLED) return false;
    const suggestion = sklandScheduleSnapshot?.infrastructure.layoutSuggestion;
    if (!suggestion) return false;
    const compact = (value: BaseBlueprint) => value.rooms.map((room) => [room.id, room.kind, room.level, room.product]);
    return JSON.stringify(compact(layout)) === JSON.stringify(compact(suggestion));
  }, [layout, sklandScheduleSnapshot?.infrastructure.layoutSuggestion]);
  const activeSklandAccount = useMemo(
    () => CLIENT_SKLAND_ENABLED
      ? sklandAccounts.find((account) => account.accountId === sklandActiveAccountId) ?? null
      : null,
    [sklandAccounts, sklandActiveAccountId]
  );
  const accountCanUseCurrentBox = boxSource === "sample" || Boolean(websiteSession);
  const hasBox = Boolean(operbox?.length);
  const hasPersonalBox = hasBox && boxSource !== "sample";
  const onboardingStatuses = onboardingStepStatuses({
    authenticated: Boolean(websiteSession),
    hasPersonalBox,
    hasSuccessfulPlan: (onboardingPreference === "completed" || onboardingPreference === "finished") && hasPersonalBox,
  });
  const onboardingCompletedCount = onboardingStatuses.filter(status => status === "complete").length + onboardingVisits.length;
  const onboardingFinished = onboardingPreference === "finished" || onboardingCompletedCount === ONBOARDING_TASK_COUNT;
  const feedbackDisabledForSampleBox = boxSource === "sample";
  const canRun = Boolean(
    operbox
    && operbox.length > 0
    && cliReady
    && accountCanUseCurrentBox
    && planRetryCountdown === 0
  );
  const sklandBindingCount = sklandBindingSummary.totalCount;
  const sklandRenewalActivity = useMemo<Activity | null>(() => sklandBindingSummary.renewalDueCount > 0 ? {
    id: `${websiteSession?.user.id}:${sklandBindingSummary.latestExpiredAt}:${sklandBindingSummary.renewalDueCount}`,
    kind: "skland-renewal",
    phase: "notice",
    error: null,
    title: intl("components_pages_SklandStatus.sklandStatus"),
    description: intl("components_pages_SklandStatus.sklandLinkSReachedTheSevenDayLimitAnd", {
      renewalDueCount: sklandBindingSummary.renewalDueCount,
    }),
  } : null, [intl, sklandBindingSummary.latestExpiredAt, sklandBindingSummary.renewalDueCount, websiteSession?.user.id]);
  const sklandTrainingSyncOptions: SklandTrainingSyncOptions = {
    enabled: Boolean(CLIENT_SKLAND_ENABLED && websiteSession?.user.id && boxSource === "skland" && activeSklandAccount && hasRestoredSession),
    active: page === "training",
    blocked: sklandBusy || sklandSessionLoading || loading || Boolean(planTask.taskId) || progressionAdjustmentActivity.loading || setupOpen,
    identity: `${websiteSession?.user.id}:${activeSklandAccount?.accountId}:${activeSklandAccount?.selectedUid}`,
    accountId: activeSklandAccount?.accountId ?? "",
    uid: activeSklandAccount?.selectedUid ?? "",
    layout,
    operbox: operbox ?? [],
    rotation: activeRotationProfile,
    fiammettaEnabled,
    resultId: canonicalResult?.diagnosticId ?? null,
    taskQueueEnabled,
    failureMessage: intl("components_pages_TrainingAdvice.syncFailed"),
    onSynced: (session) => {
      // Refresh progression without replacing the user's layout or existing schedule.
      if (!session.scheduleSnapshot || currentBoxSourceRef.current !== "skland" || currentOperboxRef.current !== operbox) return;
      workspaceMutationEpochRef.current += 1;
      setSklandScheduleSnapshot(session.scheduleSnapshot);
      setSklandStatusSnapshot(session.statusSnapshot ?? null);
      setOperbox(normalizeOperboxEntries(session.scheduleSnapshot.operbox));
      setFileName(session.scheduleSnapshot.sourceName);
    },
  };
  const websiteUserId = websiteSession?.user.id ?? null;
  const [trainingSyncLoaded, setTrainingSyncLoaded] = useState(page === "training");
  const [trainingSyncSnapshot, setTrainingSyncSnapshot] = useState<TrainingSyncSnapshot | null>(null);
  useEffect(() => {
    if (page === "training") setTrainingSyncLoaded(true);
  }, [page]);
  const sklandTrainingSync = sklandTrainingSyncOptions.enabled
    && trainingSyncSnapshot?.identity === sklandTrainingSyncOptions.identity
    && trainingSyncSnapshot.resultId === sklandTrainingSyncOptions.resultId
    ? trainingSyncSnapshot.value : null;
  const accountCloudWorkspace = useAccountCloudWorkspace(CLIENT_ACCOUNT_CLOUD_SYNC_ENABLED ? {
    userId: websiteUserId,
    hasRestoredSession,
    hasLocalSession: hadPersistedSession.current,
    preset,
    setPreset,
    layout,
    setLayout,
    operbox,
    setOperbox,
    fileName,
    setFileName,
    boxSource,
    setBoxSource,
    layoutDirty,
    setLayoutDirty,
    layoutSource,
    setLayoutSource,
    localLayoutBackup,
    setLocalLayoutBackup,
    rotationProfile: activeRotationProfile,
    setRotationProfile: applyCloudRotationProfile,
    rotationSelection: rotationKey,
    setRotationSelection: setRotationKey,
    fiammettaEnabled,
    setFiammettaEnabled,
    result: canonicalResult,
    setResult: applyCloudResult,
    onLegacyResultRejected: () => {
      setResultClearNotice(languageEffectRef.current.intl("App.legacyResultRecalculationRequired"));
    },
    activeShift,
    setActiveShift,
  } : null);

  const beginSklandStateChange = useCallback((): number => {
    sklandFullRestore.current = null;
    sklandFullRestorePending.current = false;
    posterOwnedSklandMutationRef.current = false;
    setSklandSessionLoading(false);
    return sklandRestoreGuard.current.begin();
  }, []);

  useEffect(() => {
    if (page === "calculator") hasRenderedCalculator.current = true;
  }, [page]);

  useEffect(() => {
    if (!hasRestoredSession) return;

    const preloadDeferredComponents = () => {
      void Promise.allSettled([
        loadWebsiteAccountDialog(),
        loadSetupDialog(),
        loadComponents(),
      ]);
    };
    const idleCallback = window.requestIdleCallback?.(preloadDeferredComponents, { timeout: 1_500 });
    const fallbackTimer = idleCallback === undefined
      ? window.setTimeout(preloadDeferredComponents, 250)
      : undefined;

    return () => {
      if (idleCallback !== undefined) window.cancelIdleCallback?.(idleCallback);
      if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
    };
  }, [hasRestoredSession]);

  useEffect(() => {
    if (setupOpen) setSetupMounted(true);
  }, [setupOpen]);

  useEffect(() => {
    if (websiteAuthDialogOpen) setWebsiteAuthDialogMounted(true);
  }, [websiteAuthDialogOpen]);

  useEffect(() => {
    const open = (event: Event) => {
      websiteAuthIntentRef.current = "account";
      websiteAuthReturnFocusRef.current = (event as CustomEvent<AccountSignInDetail>).detail?.trigger ?? document.activeElement as HTMLElement | null;
      setWebsiteAuthResetToken(undefined);
      setWebsiteAuthDialogOpen(true);
    };
    window.addEventListener(ACCOUNT_SIGN_IN_EVENT, open);
    return () => window.removeEventListener(ACCOUNT_SIGN_IN_EVENT, open);
  }, []);

  useEffect(() => {
    if (websiteSessionPending) return;
    const request = accountDialogRequest(window.location.href);
    if (!request) return;
    router.replace(request.cleanHref);
    if (!websiteSession || request.resetToken !== undefined) {
      websiteAuthIntentRef.current = "account";
      setWebsiteAuthResetToken(request.resetToken);
      setWebsiteAuthDialogOpen(true);
    }
  }, [pathname, searchParams, router, websiteSession, websiteSessionPending]);

  useEffect(() => {
    if (issueOpen) setIssueModalMounted(true);
  }, [issueOpen]);

  useEffect(() => {
    if (pendingProductChange) setProductModalMounted(true);
  }, [pendingProductChange]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && loading) {
        void planTask.cancel();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [loading, planTask]);

  useEffect(() => {
    if (typeof window === "undefined" || restoredLocalSession.current) return;
    restoredLocalSession.current = true;
    try {
      const restored = loadPersistedSession(window.localStorage);
      hadPersistedSession.current = Boolean(restored);
      setOnboardingVisits(parseOnboardingVisits(window.localStorage.getItem(ONBOARDING_VISITS_STORAGE_KEY)));
      setOnboardingPreference(resolveOnboardingPreference(
        window.localStorage.getItem(ONBOARDING_STORAGE_KEY),
        Boolean(restored?.result && restored.boxSource !== "sample"),
      ));
      const warningDismissed = window.localStorage.getItem(RESULT_CLEAR_WARNING_DISMISSED_KEY) === "1";
      setResultClearWarningDismissed(warningDismissed);
      if (restored) {
        const restoredPreset = resolvePreset(PRESETS.find((item) => item.label === restored.presetLabel));
        const restoredLayout = restored.layoutDirty && !validateLayoutJson(restored.layout).length
          ? structuredClone(restored.layout)
          : restoreEditableProducts(buildBlueprint(restoredPreset), restored.layout);
        const restoredOperbox = restored.operbox ? normalizeOperboxEntries(restored.operbox) : null;
        setPreset(restoredPreset);
        setLayout(restoredLayout);
        const restoredAssets = resolveRestoredSessionAssets(restored, {
          clientSklandEnabled: CLIENT_SKLAND_ENABLED,
          fallbackSklandSourceName: languageEffectRef.current.intl("App.savedOperatorData"),
        });
        const restoredBoxSource = restoredAssets.boxSource;
        const restoredSourceName = restoredAssets.sourceName;
        const restoredLayoutSource = restoredAssets.layoutSource;
        const restoredResult = restoredAssets.result;
        workspaceMutationEpochRef.current += 1;
        setOperbox(restoredOperbox);
        setFileName(restoredSourceName);
        setBoxSource(restoredBoxSource);
        setLayoutDirty(restored.layoutDirty);
        setLayoutSource(restoredLayoutSource);
        setLocalLayoutBackup(restoredAssets.localLayoutBackup);
        // 选中值与自定义时长一起恢复，避免刷新后回到默认换班方式。
        setRotationKey(restored.rotationSelection ?? restored.rotationProfile);
        setFiammettaEnabled(Boolean(restored.fiammettaEnabled));
        const restoredOverride = restoredResult?.diagnosticId
          ? readScheduleDisplayOverrides()[restoredResult.diagnosticId]
          : undefined;
        const nextOverrides = restoredResult?.diagnosticId && restoredOverride
          ? { [restoredResult.diagnosticId]: restoredOverride }
          : {};
        setScheduleDisplayOverrides(nextOverrides);
        writeScheduleDisplayOverrides(nextOverrides);
        setManualDroneShifts(
          restoredOverride?.droneTargets
            ? Object.fromEntries(Object.keys(restoredOverride.droneTargets).map((key) => [Number(key), true]))
            : {},
        );
        commitCanonicalResult(restoredResult, { preserveOverrides: true });
        setActiveShift(restoredResult ? restored.activeShift : 0);
        if (restored.legacyResultRejected) {
          setResultClearNotice(languageEffectRef.current.intl("App.legacyResultRecalculationRequired"));
        }
        initialLayoutForRestore.current = restoredLayout;
        initialBoxSource.current = restoredBoxSource;
        initialOperbox.current = restoredOperbox;
        initialLayoutSource.current = restoredLayoutSource;
        initialLocalLayoutBackup.current = restoredAssets.localLayoutBackup;
      }
    } catch {
      setStorageNotice(displayError("AIC-LOCAL-7001", languageEffectRef.current.intl("App.theBrowserCouldNotReadLocalDataButSchedules")));
    } finally {
      setHasRestoredSession(true);
    }
  }, [setBoxSource, setLayout, setLayoutDirty, setOperbox]);

  // 将 agent 生成的排班产物注入工作台：复用会话恢复路径设置全部状态，
  // 使班次切换、手动排班导入、效率视图等现有功能立即可用。
  async function applyAgentArtifact(handoff: AgentArtifactHandoff): Promise<void> {
    setAgentArtifactLoading(true);
    setAgentArtifactError(false);
    setAgentArtifactNotice(handoff);
    try {
      if (!isAgentArtifactHandoff(handoff)) throw new Error("Invalid agent session");
      const session = handoff.session;
      const restoredPreset = resolvePreset(PRESETS.find((item) => item.label === session.presetLabel));
      const restoredLayout = restoreEditableProducts(buildBlueprint(restoredPreset), session.layout as BaseBlueprint);
      const restoredOperbox = Array.isArray(session.operbox) ? normalizeOperboxEntries(session.operbox as OperBoxEntry[]) : null;
      const restoredBoxSource = (session.boxSource === "skland" || session.boxSource === "maa" ? session.boxSource : "sample") as typeof boxSource;
      setPreset(restoredPreset);
      setLayout(restoredLayout);
      setOperbox(restoredOperbox);
      setFileName(typeof session.sourceName === "string" ? session.sourceName : null);
      setBoxSource(restoredBoxSource);
      // Explicitly opening an Agent result is a local selection. A later
      // Skland/cloud restore must not replace it with the previous layout.
      setLayoutDirty(true);
      hadPersistedSession.current = true;
      setLayoutSource("local");
      setLocalLayoutBackup(null);
      setRotationKey(isRotationProfile(session.rotationProfile) ? session.rotationProfile : DEFAULT_ROTATION_PROFILE);
      setFiammettaEnabled(Boolean(session.fiammettaEnabled));
      const artifactResult = (session.result ?? null) as PublicPlanData | null;
      workspaceMutationEpochRef.current += 1;
      commitCanonicalResult(artifactResult);
      setActiveShift(0);
      initialLayoutForRestore.current = restoredLayout;
      initialBoxSource.current = restoredBoxSource;
      initialOperbox.current = restoredOperbox;
      initialLayoutSource.current = "local";
      initialLocalLayoutBackup.current = null;
      if (page !== "calculator") handleAppPageChange("calculator");
      // 成功注入后显示"可露希尔完成排班"提示横幅（数秒后自动消失），并清掉"新排班待注入"横幅。
      setAgentArtifactNotice(null);
      setAgentArtifactApplied({ preset: restoredPreset.label });
    } catch {
      // 网络等异常：同样保留横幅并显示错误，用户可重试。
      setAgentArtifactError(true);
    } finally {
      setAgentArtifactLoading(false);
    }
  }

  useEffect(() => {
    if (!hasRestoredSession || typeof window === "undefined") return;
    const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(AGENT_BROADCAST_CHANNEL) : null;
    if (channel) channel.onmessage = (event: MessageEvent) => {
      receiveAgentArtifactMessage(event.data, (handoff) => {
        setAgentArtifactNotice(handoff);
        setAgentArtifactError(false);
      });
    };
    try {
      const handoff = consumeAgentArtifactHandoff();
      if (handoff) void applyAgentArtifact(handoff);
    } catch {
      setAgentArtifactError(true);
    }
    return () => channel?.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasRestoredSession]);

  // 排班成功注入工作台后的"可露希尔完成排班"提示横幅，数秒后自动消失。
  useEffect(() => {
    if (!agentArtifactApplied) return;
    const timer = window.setTimeout(() => setAgentArtifactApplied(null), 6000);
    return () => window.clearTimeout(timer);
  }, [agentArtifactApplied]);

  const reportPersistenceFailure = useEffectEvent(() => {
    setStorageNotice(displayError("AIC-LOCAL-7001", intl("App.theBrowserCouldNotSaveLocalDataButSchedules")));
  });
  useEffect(() => {
    if (!hasRestoredSession || typeof window === "undefined") return;
    writeScheduleDisplayOverrides(scheduleDisplayOverrides);
  }, [hasRestoredSession, scheduleDisplayOverrides]);

  useEffect(() => {
    if (!hasRestoredSession || typeof window === "undefined") return;
    if (skipNextPersistence.current) {
      skipNextPersistence.current = false;
      return;
    }
    try {
      persistSession(window.localStorage, {
        presetLabel: preset.label,
        layout,
        operbox,
        sourceName: fileName,
        boxSource,
        layoutDirty,
        layoutSource,
        localLayoutBackup,
        rotationProfile: activeRotationProfile,
        rotationSelection: rotationKey,
        customRotation,
        fiammettaEnabled,
        result: canonicalResult,
        activeShift,
      });
      setStorageNotice(null);
    } catch {
      reportPersistenceFailure();
    }
  }, [hasRestoredSession, preset, layout, operbox, fileName, boxSource, layoutDirty, layoutSource, localLayoutBackup, rotationKey, activeRotationProfile, customRotation, fiammettaEnabled, canonicalResult, activeShift]);

  useEffect(() => {
    let cancelled = false;
    if (!hasRestoredSession) return;
    void getHealth()
      .then((health) => {
        if (cancelled) return;
        setSklandConfigured(Boolean(CLIENT_SKLAND_ENABLED && health.skland?.available));
        setSklandDisabledReason(CLIENT_SKLAND_ENABLED ? health.skland?.message ?? null : null);
        setTaskQueueEnabled(Boolean(health.taskQueue?.enabled));
        if (health.plannerReady) {
          setCliReady(true);
          setApiError(null);
        } else {
          setCliReady(false);
          setApiError(displayError("AIC-PLAN-3001", languageEffectRef.current.intl("App.theSchedulingServiceIsTemporarilyUnavailableTryAgainLater"), true));
        }
      })
      .catch((error) => {
        if (cancelled) return;
        setCliReady(false);
        setApiError(toDisplayError(error, languageEffectRef.current.intl("App.theSchedulingServiceIsTemporarilyUnavailableTryAgainLater")));
      });
    return () => {
      cancelled = true;
    };
  }, [hasRestoredSession]);

  useEffect(() => {
    if (
      !CLIENT_SKLAND_ENABLED
      || !hasRestoredSession
      || websiteSessionPending
      || !websiteUserId
    ) return;
    const generation = beginSklandStateChange();
    let cancelled = false;
    void getSklandAccounts("summary")
      .then((session) => {
        if (
          cancelled
          || !sklandRestoreGuard.current.canApplySummary(generation)
        ) return;
        setSklandConfigured(session.configured);
        setSklandDisabledReason(session.disabledReason ?? null);
        setSklandAccounts(session.accounts);
        setSklandActiveAccountId(session.activeAccountId);
        setSklandBindingSummary(bindingSummaryFromSession(session));
      })
      .catch(() => {
        // 摘要失败不清除已有身份；需要实时快照的页面会独立提供可操作错误。
      });
    return () => {
      cancelled = true;
    };
  }, [beginSklandStateChange, hasRestoredSession, websiteAuthReloadKey, websiteSessionPending, websiteUserId]);

  useEffect(() => {
    if (websiteSessionPending || !websiteSession || !websiteAuthDialogOpen || websiteAuthResetToken !== undefined) return;
    const intent = websiteAuthIntentRef.current;
    if (!intent) return;
    websiteAuthIntentRef.current = null;
    const trigger = websiteAuthReturnFocusRef.current;
    websiteAuthReturnFocusRef.current = null;
    setWebsiteAuthDialogOpen(false);
    websiteIntentContinuationRef.current(intent);
    if (intent === "account" || intent === "run") {
      websiteAuthFocusReturnTimerRef.current = window.setTimeout(() => {
        websiteAuthFocusReturnTimerRef.current = null;
        const target = trigger?.isConnected ? trigger : document.querySelector<HTMLElement>('[data-sidebar-account-trigger]');
        target?.focus();
      }, WEBSITE_AUTH_FOCUS_RETURN_DELAY_MS);
    }
  }, [websiteAuthDialogOpen, websiteAuthResetToken, websiteSession, websiteSessionPending]);

  const manualCodeParam = page === "manual" ? searchParams.get("code") : null;
  const manualTargetKey = page === "manual" ? (manualCodeParam ? `code:${manualCodeParam}` : "local") : null;
  const currentPageRef = useRef<AppPage>(page);
  const currentManualTargetKeyRef = useRef<string | null>(manualTargetKey);
  useLayoutEffect(() => {
    currentPageRef.current = page;
    currentManualTargetKeyRef.current = manualTargetKey;
  }, [manualTargetKey, page]);
  const isPosterSklandWriteBlocked = useCallback((): boolean => {
    if (
      posterSklandSyncRef.current
      || posterWorkingCopyActiveRef.current
      || posterSklandSessionOnlyRef.current
      || reopenPosterSetupOnMountRef.current
      || pendingPosterResumeRef.current
      || Boolean(manualCodeParam)
    ) {
      return true;
    }
    if (typeof window !== "undefined") {
      const currentPage = workbenchPageFromPathname(window.location.pathname);
      if (currentPage === "manual") {
        const params = new URLSearchParams(window.location.search);
        if (params.get("code")) return true;
        try {
          if (window.sessionStorage.getItem(`${POSTER_HANDOFF_KEY}.manual`)) return true;
        } catch {
          // Ignore storage access failure.
        }
      }
    }
    return false;
  }, [manualCodeParam]);

  useEffect(() => {
    if (!hasRestoredSession || websiteSessionPending) return;
    if (!CLIENT_SKLAND_ENABLED) {
      setSklandSessionLoading(false);
      return;
    }

    const generation = sklandRestoreGuard.current.current();
    let cancelled = false;
    statusLoadingRequestRef.current = null;

    if (!websiteUserId) {
      sklandRestoreGuard.current.acceptFull(generation);
      sklandRoleSwitchInFlightEpochRef.current = null;
      updateSklandSnapshotStale(false);
      setSklandBusy(false);
      setSklandAccounts([]);
      setSklandActiveAccountId(null);
      setSklandBindingSummary(emptySklandBindingSummary());
      setSklandScheduleSnapshot(null);
      setSklandStatusSnapshot(null);
      setSklandError(null);
      setSklandSessionLoading(false);
      return;
    }

    const shouldLoadFullSklandSession = (
      page === "skland"
      || page === "gacha"
      || initialBoxSource.current === "skland"
      || !initialOperbox.current
      || setupOpen
    );
    if (!shouldLoadFullSklandSession) {
      setSklandSessionLoading(false);
      return;
    }

    sklandFullRestorePending.current = true;
    setSklandSessionLoading(true);
    let restore = sklandFullRestore.current;
    if (!restore || restore.generation !== generation) {
      restore = {
        generation,
        reloadKey: websiteAuthReloadKey,
        fromPosterSync: Boolean(posterSklandSyncRef.current),
        result: getSklandAccounts()
          .then((session) => ({ session }))
          .catch((error: unknown) => ({ error })),
      };
      sklandFullRestore.current = restore;
    }
    let shouldInvalidateCache = false;
    void restore.result
      .then((resolved) => {
        if ("error" in resolved) throw resolved.error;
        if (cancelled || sklandFullRestore.current !== restore || !sklandRestoreGuard.current.acceptFull(generation)) return;
        if (sklandRoleSwitchInFlightEpochRef.current !== null) {
          shouldInvalidateCache = true;
          return;
        }
        const session = resolved.session;
        const bindingSummary = bindingSummaryFromSession(session);
        setSklandError(null);
        setSklandConfigured(session.configured);
        setSklandDisabledReason(session.disabledReason ?? null);
        setSklandAccounts(session.accounts);
        setSklandActiveAccountId(session.activeAccountId);
        setSklandBindingSummary(bindingSummary);
        setSklandStatusSnapshot(session.statusSnapshot ?? null);
        if (session.authenticated && session.scheduleSnapshot) {
          updateSklandSnapshotStale(false);
          setSklandScheduleSnapshot(session.scheduleSnapshot);
          if (!isPosterSklandWriteBlocked() && !restore.fromPosterSync) {
            if (currentBoxSourceRef.current === "skland" || !currentOperboxRef.current?.length) {
              workspaceMutationEpochRef.current += 1;
              setOperbox(normalizeOperboxEntries(session.scheduleSnapshot.operbox));
              setFileName(session.scheduleSnapshot.sourceName);
              setBoxSource("skland");
            }
            if (
              !currentLayoutDirtyRef.current
              && (initialBoxSource.current === "skland" || !initialOperbox.current)
              && session.scheduleSnapshot.infrastructure.layoutSuggestion
            ) {
              workspaceMutationEpochRef.current += 1;
              const suggestion = session.scheduleSnapshot.infrastructure.layoutSuggestion;
              setLayout(mergeSklandLayout(initialLayoutForRestore.current, suggestion));
              setLocalLayoutBackup(
                initialLayoutSource.current === "local"
                  ? structuredClone(initialLayoutForRestore.current)
                  : initialLocalLayoutBackup.current
              );
              setLayoutSource("skland");
              setPreset(resolvePreset(PRESETS.find((item) => item.label === session.scheduleSnapshot?.infrastructure.layoutLabel)));
            }
          }
        } else {
          shouldInvalidateCache = true;
          setSklandScheduleSnapshot(null);
          setSklandStatusSnapshot(null);
        }
      })
      .catch((error) => {
        if (cancelled || sklandFullRestore.current !== restore || !sklandRestoreGuard.current.isCurrent(generation)) return;
        shouldInvalidateCache = true;
        setSklandError(toDisplayError(error, languageEffectRef.current.intl("App.couldNotRestoreTheSklandSessionRefreshAndTry")));
      })
      .finally(() => {
        const isCurrentRestore = sklandFullRestore.current === restore;
        if (isCurrentRestore) sklandFullRestorePending.current = false;
        if (!cancelled && isCurrentRestore && sklandRestoreGuard.current.isCurrent(generation)) {
          setSklandSessionLoading(false);
        }
        if (isCurrentRestore && shouldInvalidateCache) {
          sklandFullRestore.current = null;
        }
      });
    return () => {
      cancelled = true;
    };
  }, [hasRestoredSession, isPosterSklandWriteBlocked, page, setBoxSource, setLayout, setOperbox, setupOpen, updateSklandSnapshotStale, websiteAuthReloadKey, websiteSessionPending, websiteUserId]);

  useEffect(() => {
    if (
      !CLIENT_SKLAND_ENABLED
      || (page !== "skland" && page !== "gacha")
      || !activeSklandAccount
      || sklandStatusSnapshot?.player.uid === activeSklandAccount.selectedUid
      || sklandFullRestorePending.current
      || sklandSessionLoading
      || sklandError
      || statusLoadingRequestRef.current?.accountId === activeSklandAccount.accountId
    ) return;
    let cancelled = false;
    let ownsBusy = true;
    const requestToken = {
      accountId: activeSklandAccount.accountId,
      token: ++statusLoadingTokenRef.current,
    };
    statusLoadingRequestRef.current = requestToken;
    setSklandBusy(true);
    void refreshSklandStatus()
      .then((status) => {
        if (cancelled) return;
        setSklandAccounts(status.accounts);
        setSklandActiveAccountId(status.activeAccountId);
        setSklandStatusSnapshot(status.snapshot ?? null);
        setSklandError(null);
      })
      .catch((error) => {
        if (!cancelled) setSklandError(toDisplayError(error, languageEffectRef.current.intl("App.couldNotLoadTheStatusCenterTryAgainLater")));
      })
      .finally(() => {
        if (statusLoadingRequestRef.current === requestToken) {
          statusLoadingRequestRef.current = null;
        }
        if (!cancelled && ownsBusy) {
          ownsBusy = false;
          if (sklandRoleSwitchInFlightEpochRef.current === null) {
            setSklandBusy(false);
          }
        }
      });
    return () => {
      cancelled = true;
      if (statusLoadingRequestRef.current === requestToken) {
        statusLoadingRequestRef.current = null;
      }
      if (ownsBusy) {
        ownsBusy = false;
        if (sklandRoleSwitchInFlightEpochRef.current === null) {
          setSklandBusy(false);
        }
      }
    };
  }, [activeSklandAccount, page, sklandError, sklandSessionLoading, sklandStatusReloadKey, sklandStatusSnapshot]);

  async function handleFile(file: File, signal?: AbortSignal): Promise<void> {
    try {
      const { readOperboxFile } = await import("@riic/arknights-domain/operbox");
      const entries = await readOperboxFile(file);
      signal?.throwIfAborted();
      setOperbox(entries);
      setFileName(file.name);
      setBoxSource("maa");
      setInputError(null);
      clearPlanResult();
    } catch (error) {
      if (signal?.aborted) throw error;
      setInputErrorCode("AIC-BOX-1101");
      throw new Error(localize_App.text(locale, "additional1", { choice1: (!(locale === "en")) && (error instanceof Error) ? "yes" : "no", value2: (!(locale === "en") && (error instanceof Error)) ? String(error.message) : "" }), { cause: error });
    }
  }

  function applySklandSnapshot(
    snapshot: SklandScheduleSnapshot,
    applyLayoutWhenClean = true,
    options?: { fromPosterSync?: boolean },
  ) {
    updateSklandSnapshotStale(false);
    setSklandScheduleSnapshot(snapshot);
    if (posterSklandSyncRef.current || options?.fromPosterSync) {
      posterSklandSessionOnlyRef.current = true;
      return;
    }
    posterSklandSessionOnlyRef.current = false;
    setOperbox(normalizeOperboxEntries(snapshot.operbox));
    setFileName(snapshot.sourceName);
    setBoxSource("skland");
    setInputMode("skland");
    clearPlanResult();
    if (applyLayoutWhenClean && !layoutDirty && snapshot.infrastructure.layoutSuggestion) {
      if (layoutSource === "local") setLocalLayoutBackup(structuredClone(layout));
      setLayout((current) => mergeSklandLayout(current, snapshot.infrastructure.layoutSuggestion as BaseBlueprint));
      setLayoutSource("skland");
      setPreset(resolvePreset(PRESETS.find((item) => item.label === snapshot.infrastructure.layoutLabel)));
      setLayoutDirty(false);
    }
  }

  function applySklandSession(
    session: SklandSessionData,
    applyLayoutWhenClean = true,
    options?: { fromPosterSync?: boolean },
  ) {
    const fromPosterSync = Boolean(posterSklandSyncRef.current || options?.fromPosterSync);
    // Role changes and sign-out are authoritative for this restore generation.
    // Route renders must not start another restore over the completed mutation.
    sklandFullRestore.current = {
      generation: sklandRestoreGuard.current.current(),
      reloadKey: websiteAuthReloadKey,
      fromPosterSync,
      result: Promise.resolve({ session }),
    };
    sklandFullRestorePending.current = false;
    setSklandSessionLoading(false);
    setSklandAccounts(session.accounts);
    setSklandActiveAccountId(session.activeAccountId);
    setSklandBindingSummary(bindingSummaryFromSession(session));
    setSklandStatusSnapshot(session.statusSnapshot ?? null);
    if (session.authenticated && session.scheduleSnapshot) {
      applySklandSnapshot(session.scheduleSnapshot, applyLayoutWhenClean, { fromPosterSync });
      return;
    }
    sklandRoleSwitchInFlightEpochRef.current = null;
    updateSklandSnapshotStale(false);
    setSklandScheduleSnapshot(null);
    if (fromPosterSync) return;
    if (boxSource === "skland") {
      setOperbox(null);
      setFileName(null);
      setBoxSource("sample");
      clearPlanResult();
    }
  }

  async function handleMaaPaste(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted || !setupOpenRef.current || posterWorkingCopyActiveRef.current) return false;
    const controller = new AbortController();
    personalMaaAbortRef.current?.abort();
    personalMaaAbortRef.current = controller;
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    if (controller.signal.aborted || !setupOpenRef.current || posterWorkingCopyActiveRef.current) {
      signal?.removeEventListener("abort", onExternalAbort);
      if (personalMaaAbortRef.current === controller) personalMaaAbortRef.current = null;
      return false;
    }
    setInputError(null);
    try {
      const { readOperboxText } = await import("@riic/arknights-domain/operbox");
      if (controller.signal.aborted || !setupOpenRef.current || posterWorkingCopyActiveRef.current) return false;
      const entries = await readOperboxText(maaPaste);
      if (controller.signal.aborted || !setupOpenRef.current || posterWorkingCopyActiveRef.current) return false;
      setOperbox(entries);
      setFileName(intl("App.pastedArknightsOperboxExportJson"));
      setBoxSource("maa");
      clearPlanResult();
      return true;
    } catch (error) {
      if (controller.signal.aborted || !setupOpenRef.current || posterWorkingCopyActiveRef.current) return false;
      setInputError(localize_App.text(locale, "additional2", { choice1: (!(locale === "en")) && (error instanceof Error) ? "yes" : "no", value2: (!(locale === "en") && (error instanceof Error)) ? String(error.message) : "" }));
      setInputErrorCode("AIC-BOX-1101");
      return false;
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      if (personalMaaAbortRef.current === controller) personalMaaAbortRef.current = null;
    }
  }

  function handleManualBox(entries: OperBoxEntry[]) {
    setInputError(null);
    setOperbox(normalizeOperboxEntries(entries));
    setFileName(intl("App.manuallySelectedBox"));
    setBoxSource("maa");
    clearPlanResult();
  }

  function currentPosterRouteKey(): string {
    if (typeof window === "undefined") return "";
    const params = new URLSearchParams(window.location.search);
    return `${window.location.pathname}?code=${params.get("code") ?? ""}`;
  }

  async function handleManualPosterBoxFile(file: File, signal?: AbortSignal): Promise<void> {
    const epoch = posterWorkingCopyEpochRef.current;
    const routeKey = currentPosterRouteKey();
    if (!posterWorkingCopyActiveRef.current) return;
    const controller = new AbortController();
    posterImportAbortRef.current?.abort();
    posterImportAbortRef.current = controller;
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    try {
      const { readOperboxFile } = await import("@riic/arknights-domain/operbox");
      const entries = await readOperboxFile(file);
      controller.signal.throwIfAborted();
      if (
        !posterWorkingCopyActiveRef.current
        || posterWorkingCopyEpochRef.current !== epoch
        || currentPosterRouteKey() !== routeKey
      ) return;
      bumpPosterContextRevision();
      setManualPosterBox(entries);
      setInputError(null);
    } catch (error) {
      if (
        controller.signal.aborted
        || !posterWorkingCopyActiveRef.current
        || posterWorkingCopyEpochRef.current !== epoch
        || currentPosterRouteKey() !== routeKey
      ) {
        if (signal?.aborted) throw error;
        return;
      }
      setInputErrorCode("AIC-BOX-1101");
      throw new Error(localize_App.text(locale, "additional1", { choice1: (!(locale === "en")) && (error instanceof Error) ? "yes" : "no", value2: (!(locale === "en") && (error instanceof Error)) ? String(error.message) : "" }), { cause: error });
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      if (posterImportAbortRef.current === controller) posterImportAbortRef.current = null;
    }
  }

  async function handleManualPosterMaaPaste(signal?: AbortSignal): Promise<boolean> {
    const epoch = posterWorkingCopyEpochRef.current;
    const routeKey = currentPosterRouteKey();
    if (!posterWorkingCopyActiveRef.current) return false;
    const controller = new AbortController();
    posterImportAbortRef.current?.abort();
    posterImportAbortRef.current = controller;
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    setInputError(null);
    try {
      const { readOperboxText } = await import("@riic/arknights-domain/operbox");
      const entries = await readOperboxText(maaPaste);
      if (
        controller.signal.aborted
        || !posterWorkingCopyActiveRef.current
        || posterWorkingCopyEpochRef.current !== epoch
        || currentPosterRouteKey() !== routeKey
      ) {
        return false;
      }
      bumpPosterContextRevision();
      setManualPosterBox(entries);
      return true;
    } catch (error) {
      if (
        controller.signal.aborted
        || !posterWorkingCopyActiveRef.current
        || posterWorkingCopyEpochRef.current !== epoch
        || currentPosterRouteKey() !== routeKey
      ) {
        return false;
      }
      setInputError(localize_App.text(locale, "additional2", { choice1: (!(locale === "en")) && (error instanceof Error) ? "yes" : "no", value2: (!(locale === "en") && (error instanceof Error)) ? String(error.message) : "" }));
      setInputErrorCode("AIC-BOX-1101");
      return false;
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      if (posterImportAbortRef.current === controller) posterImportAbortRef.current = null;
    }
  }

  function handleManualPosterBox(entries: OperBoxEntry[]) {
    if (!posterWorkingCopyActiveRef.current) return;
    setInputError(null);
    bumpPosterContextRevision();
    setManualPosterBox(normalizeOperboxEntries(entries));
  }

  async function handleSklandRole(accountId: string, uid: string) {
    if (posterSklandPendingNavigationRef.current) return;
    const initiatedFromPosterSync = Boolean(posterSklandSyncRef.current);
    const posterSyncEpoch = posterSklandSyncRef.current?.syncEpoch ?? null;
    const posterSyncTargetKey = posterSklandSyncRef.current?.targetKey ?? null;
    const posterSyncDocumentToken = posterSklandSyncRef.current?.documentToken ?? null;
    const mutationEpoch = ++sklandMutationEpochRef.current;
    sklandRoleSwitchInFlightEpochRef.current = mutationEpoch;
    updateSklandSnapshotStale(true);
    const generation = beginSklandStateChange();
    posterOwnedSklandMutationRef.current = initiatedFromPosterSync;
    setSklandBusy(true);
    setSklandError(null);
    const isPosterSyncValid = () => !initiatedFromPosterSync || (
      posterSklandSyncEpochRef.current === posterSyncEpoch
      && posterSyncTargetKey !== null
      && posterSyncDocumentToken !== null
      && posterDocumentTokenRef.current === posterSyncDocumentToken
      && (
        (
          currentPageRef.current === "skland"
          && posterSklandSyncRef.current?.targetKey === posterSyncTargetKey
          && posterSklandSyncRef.current?.documentToken === posterSyncDocumentToken
        )
        || (
          currentPageRef.current === "manual"
          && currentManualTargetKeyRef.current === posterSyncTargetKey
          && (
            posterWorkingCopyActiveRef.current
            || pendingPosterResumeRef.current?.targetKey === posterSyncTargetKey
          )
          && (
            !pendingPosterResumeRef.current
            || pendingPosterResumeRef.current.documentToken === posterSyncDocumentToken
          )
        )
      )
    );
    try {
      const session = await selectSklandRole(accountId, uid);
      if (
        !sklandRestoreGuard.current.isCurrent(generation)
        || sklandMutationEpochRef.current !== mutationEpoch
        || !isPosterSyncValid()
      ) return;
      if (!session.authenticated || !session.scheduleSnapshot) throw new Error(intl("App.couldNotSwitchCharacter"));
      if (sklandRoleSwitchInFlightEpochRef.current === mutationEpoch) {
        sklandRoleSwitchInFlightEpochRef.current = null;
        updateSklandSnapshotStale(false);
      }
      sklandRestoreGuard.current.acceptFull(generation);
      applySklandSession(session, false, { fromPosterSync: initiatedFromPosterSync });
    } catch (error) {
      if (
        !sklandRestoreGuard.current.isCurrent(generation)
        || sklandMutationEpochRef.current !== mutationEpoch
        || !isPosterSyncValid()
      ) return;
      sklandFullRestore.current = null;
      sklandFullRestorePending.current = false;
      setSklandSessionLoading(false);
      const normalized = toDisplayError(error, intl("App.couldNotSwitchCharacterTryAgainLater"));
      setSklandError(normalized);
      try {
        const current = await getSklandAccounts();
        if (
          !sklandRestoreGuard.current.acceptFull(generation)
          || sklandMutationEpochRef.current !== mutationEpoch
          || !isPosterSyncValid()
        ) return;
        if (sklandRoleSwitchInFlightEpochRef.current === mutationEpoch) {
          sklandRoleSwitchInFlightEpochRef.current = null;
          updateSklandSnapshotStale(false);
        }
        sklandFullRestorePending.current = false;
        setSklandSessionLoading(false);
        setSklandAccounts(current.accounts);
        setSklandActiveAccountId(current.activeAccountId);
        setSklandBindingSummary(bindingSummaryFromSession(current));
        setSklandStatusSnapshot(current.statusSnapshot ?? null);
        if (current.authenticated && current.scheduleSnapshot) {
          sklandFullRestore.current = {
            generation,
            reloadKey: websiteAuthReloadKey,
            fromPosterSync: initiatedFromPosterSync,
            result: Promise.resolve({ session: current }),
          };
          applySklandSnapshot(current.scheduleSnapshot, false, { fromPosterSync: initiatedFromPosterSync });
        } else {
          sklandFullRestore.current = null;
          setSklandScheduleSnapshot(null);
        }
      } catch {
        if (
          sklandRestoreGuard.current.isCurrent(generation)
          && sklandMutationEpochRef.current === mutationEpoch
          && isPosterSyncValid()
        ) {
          sklandFullRestore.current = null;
          sklandFullRestorePending.current = false;
          setSklandSessionLoading(false);
        }
        if (sklandRoleSwitchInFlightEpochRef.current === mutationEpoch) {
          sklandRoleSwitchInFlightEpochRef.current = null;
          if (initiatedFromPosterSync) {
            setSklandScheduleSnapshot(null);
            updateSklandSnapshotStale(false);
          }
        }
        // 非副本场景保留状态中心视图，但保持 sklandSnapshotStale 阻止未确认快照写入 Box。
      }
    } finally {
      if (sklandRoleSwitchInFlightEpochRef.current === mutationEpoch) {
        sklandRoleSwitchInFlightEpochRef.current = null;
      }
      if (posterOwnedSklandMutationRef.current && sklandMutationEpochRef.current === mutationEpoch) {
        posterOwnedSklandMutationRef.current = false;
      }
      if (
        sklandRestoreGuard.current.isCurrent(generation)
        && sklandMutationEpochRef.current === mutationEpoch
      ) {
        setSklandBusy(false);
      }
    }
  }

  async function handleSklandLogout() {
    if (!sklandActiveAccountId || posterSklandPendingNavigationRef.current) return;
    const initiatedFromPosterSync = Boolean(posterSklandSyncRef.current);
    const posterSyncEpoch = posterSklandSyncRef.current?.syncEpoch ?? null;
    const posterSyncTargetKey = posterSklandSyncRef.current?.targetKey ?? null;
    const posterSyncDocumentToken = posterSklandSyncRef.current?.documentToken ?? null;
    const mutationEpoch = ++sklandMutationEpochRef.current;
    const generation = beginSklandStateChange();
    posterOwnedSklandMutationRef.current = initiatedFromPosterSync;
    setSklandBusy(true);
    setSklandError(null);
    const isPosterSyncValid = () => !initiatedFromPosterSync || (
      posterSklandSyncEpochRef.current === posterSyncEpoch
      && posterSyncTargetKey !== null
      && posterSyncDocumentToken !== null
      && posterDocumentTokenRef.current === posterSyncDocumentToken
      && (
        (
          currentPageRef.current === "skland"
          && posterSklandSyncRef.current?.targetKey === posterSyncTargetKey
          && posterSklandSyncRef.current?.documentToken === posterSyncDocumentToken
        )
        || (
          currentPageRef.current === "manual"
          && currentManualTargetKeyRef.current === posterSyncTargetKey
          && (
            posterWorkingCopyActiveRef.current
            || pendingPosterResumeRef.current?.targetKey === posterSyncTargetKey
          )
          && (
            !pendingPosterResumeRef.current
            || pendingPosterResumeRef.current.documentToken === posterSyncDocumentToken
          )
        )
      )
    );
    try {
      const session = await deleteSklandAccount(sklandActiveAccountId);
      if (
        !sklandRestoreGuard.current.acceptFull(generation)
        || sklandMutationEpochRef.current !== mutationEpoch
        || !isPosterSyncValid()
      ) return;
      applySklandSession(session, false, { fromPosterSync: initiatedFromPosterSync });
    } catch (error) {
      if (
        !sklandRestoreGuard.current.isCurrent(generation)
        || sklandMutationEpochRef.current !== mutationEpoch
        || !isPosterSyncValid()
      ) return;
      const normalized = toDisplayError(error, intl("App.couldNotSignOutOfSklandTryAgainLater"));
      setSklandError(normalized);
    } finally {
      if (posterOwnedSklandMutationRef.current && sklandMutationEpochRef.current === mutationEpoch) {
        posterOwnedSklandMutationRef.current = false;
      }
      if (
        sklandRestoreGuard.current.isCurrent(generation)
        && sklandMutationEpochRef.current === mutationEpoch
      ) {
        setSklandBusy(false);
      }
    }
  }

  function handleApplySklandLayout() {
    if (posterSklandSyncRef.current || posterSklandPendingNavigationRef.current) return;
    const suggestion = sklandScheduleSnapshot?.infrastructure.layoutSuggestion;
    if (!suggestion) return;
    if (layoutSource === "local") setLocalLayoutBackup(structuredClone(layout));
    setLayout((current) => mergeSklandLayout(current, suggestion));
    setLayoutSource("skland");
    setPreset(resolvePreset(PRESETS.find((item) => item.label === sklandScheduleSnapshot.infrastructure.layoutLabel)));
    setLayoutDirty(false);
    clearPlanResult();
  }

  async function runPlanForLayout(
    planLayout: BaseBlueprint,
    retryUnavailable = false,
    planInput: { operbox: OperBoxEntry[] | null; sourceName: string | null; boxSource: BoxSource } = {
      operbox,
      sourceName: fileName,
      boxSource,
    },
  ): Promise<boolean> {
    setProgressionAdjustmentActivity({ active: false, loading: false, completed: false, error: null });
    if (!planInput.operbox) return false;
    if (planRetryCountdown > 0) return false;
    planClickAtRef.current = performance.now();
    trackTelemetry({ type: "interaction", name: "plan_click", page: "calculator" });
    const layoutError = layoutValidationError(planLayout, locale);
    if (layoutError) {
      return rejectBeforeSubmit(displayError("AIC-LAYOUT-1201", layoutError));
    }
    // 自定义时长不合法时，即使绕过了配置窗口的禁用按钮也不发起请求。
    if (resolvedRotation === null) {
      return rejectBeforeSubmit(displayError(
        "AIC-REQ-1001",
        intl("App.rotationCycleInvalidSummary", { allowed: ALLOWED_CYCLE_HOURS.join(" / ") }),
      ));
    }
    // 亏电布局同样在本地拦下，口径与配置窗口一致。
    const power = computePowerBudget(planLayout);
    if (!power.ok) {
      return rejectBeforeSubmit(displayError(
        "AIC-LAYOUT-1201",
        intl("App.powerShortfallSummary", {
          value1: power.consumed - power.generated,
          consumed: power.consumed,
          generated: power.generated,
        }),
      ));
    }
    if (!cliReady && !retryUnavailable) {
      setApiError(displayError("AIC-PLAN-3001", intl("App.theSchedulingServiceIsTemporarilyUnavailableTryAgainLater"), true));
      return false;
    }
    void import("@/product-assets").then(({ preloadProductIcons }) => preloadProductIcons());
    setPlanSubmissionSeq((current) => current + 1);
    setLoading(true);
    setResultClearNotice(null);
    setInputError(null);
    setApiError(null);
    clearIssueState();

    try {
      trackTelemetry({ type: "interaction", name: "plan_submit", page: "calculator" });
      const submittedRotationKey = encodeRotationKey(resolvedRotation);
      const submittedRotationProfile: RotationProfile = isRotationProfile(submittedRotationKey)
        ? submittedRotationKey
        : DEFAULT_ROTATION_PROFILE;
      const payload = {
        layout: planLayout,
        operbox: normalizeOperboxEntries(planInput.operbox),
        sourceName: planInput.sourceName,
        boxSource: planInput.boxSource,
        rotation: resolvedRotation,
        fiammetta_enable: effectiveFiammettaSetting(planInput.operbox, submittedRotationProfile, fiammettaEnabled),
        supportCombinationsEnable: supportCombinationsEnabled,
      };
      if (!taskQueueEnabled || payload.boxSource === "sample") {
        planTask.complete(await computePlan(payload), { submittedRotationKey });
        return true;
      }
      const submitted = await submitPlanTask(payload);
      if (submitted.status === "done") planTask.complete(submitted.result, { submittedRotationKey });
      else planTask.begin(submitted, { submittedRotationKey });
      return true;
    } catch (error) {
      const normalized = toDisplayError(error, intl("App.theScheduleRequestFailedTryAgainLater"));
      setApiError(normalized);
      if (normalized.retryAfterSeconds) startPlanRetryCooldown(normalized.retryAfterSeconds);
      setLoading(false);
      return false;
    }
  }

  function handleCancelRun() {
    void planTask.cancel().then((cancelled) => {
      if (cancelled) setApiError(null);
    });
  }

  async function handleRun() {
    await runPlanForLayout(layout);
  }

  async function handleSimulateUpgrades(trialOperbox: OperBoxEntry[]): Promise<PublicPlanData> {
    if (!operbox) throw new Error(intl("App.importOperatorDataFirst"));
    if (!trialOperbox.some((entry) => entry.own)) throw new Error(intl("App.selectAtLeastOneOperatorForTheSimulation"));
    if (resolvedRotation === null) {
      throw new ApiClientError(displayError(
        "AIC-REQ-1001",
        intl("App.rotationCycleInvalidSummary", { allowed: ALLOWED_CYCLE_HOURS.join(" / ") }),
      ));
    }
    const submittedRotation = resolvedRotation;
    const submittedRotationKey = encodeRotationKey(submittedRotation);
    const submittedRotationProfile: RotationProfile = isRotationProfile(submittedRotationKey)
      ? submittedRotationKey
      : DEFAULT_ROTATION_PROFILE;
    const normalizedTrialOperbox = normalizeOperboxEntries(trialOperbox);
    const submittedMutationEpoch = workspaceMutationEpochRef.current;
    const submittedBoxSource = boxSource;
    const submittedBaseline = canonicalResultRef.current;
    const nextBoxSource = upgradeSimulationBoxSource(submittedBoxSource);
    setProgressionAdjustmentActivity({ active: true, loading: true, completed: false, error: null });
    trackTelemetry({ type: "interaction", name: "upgrade_simulation_submit", page: "calculator" });
    try {
      const payload = {
        layout,
        operbox: normalizedTrialOperbox,
        sourceName: intl("App.progressionAdjustmentBoxJson"),
        // 示例数据的替代 BOX 不能沿用 sample；森空岛来源则保留其数据归属标签。
        boxSource: nextBoxSource,
        rotation: submittedRotation,
        fiammetta_enable: effectiveFiammettaSetting(normalizedTrialOperbox, submittedRotationProfile, fiammettaEnabled),
        supportCombinationsEnable: supportCombinationsEnabled,
      };
      const response = taskQueueEnabled
        ? await progressionAdjustmentTask.run(await submitPlanTask(payload))
        : await computePlan(payload);
      // 若等待期间工作区已变更，放弃写回避免旧试算覆盖新工作区状态。
      if (workspaceMutationEpochRef.current === submittedMutationEpoch) {
        workspaceMutationEpochRef.current += 1;
        setOperbox(normalizedTrialOperbox);
        setFileName(intl("App.progressionAdjustedBox"));
        setBoxSource(nextBoxSource);
        setInputMode("manual");
        commitCanonicalResult(response, { baseline: submittedBaseline, variant: "trial" });
        setActiveShift(0);
        setLayout((current) => resolvePlanPresentationLayout(current, response));
      }
      setProgressionAdjustmentActivity({ active: true, loading: false, completed: true, error: null, schedule: response.schedule });
      trackTelemetry({ type: "interaction", name: "upgrade_simulation_response", page: "calculator" });
      return response;
    } catch (error) {
      const normalized = toDisplayError(error, intl("App.progressionAdjustmentFailedPleaseTryAgainLater"));
      setProgressionAdjustmentActivity({
        active: true,
        loading: false,
        completed: false,
        // 弹窗保留原始错误并允许重新提交；Live Activity 不触发普通排班的重试入口。
        error: { ...normalized, retryable: false },
      });
      throw error;
    }
  }

  async function handleRunSampleTrial(): Promise<boolean> {
    if (sampleTrialInFlightRef.current) return false;
    sampleTrialInFlightRef.current = true;
    setSampleLoading(true);
    setInputError(null);
    workspaceMutationEpochRef.current += 1;
    commitCanonicalResult(null);
    clearIssueState();
    try {
      const sample = await getSampleOperbox();
      const sampleOperbox = normalizeOperboxEntries(sample.operbox);
      setOperbox(sampleOperbox);
      setFileName(sample.sourceName);
      setBoxSource("sample");
      return await runPlanForLayout(layout, false, {
        operbox: sampleOperbox,
        sourceName: sample.sourceName,
        boxSource: "sample",
      });
    } catch (error) {
      setInputError(localize_App.text(locale, "additional3", { choice1: (!(locale === "en")) && (error instanceof Error) ? "yes" : "no", value2: (!(locale === "en") && (error instanceof Error)) ? String(error.message) : "" }));
      const normalized = toDisplayError(error, intl("App.couldNotReadSampleDataTryAgainLater"));
      setInputErrorCode(normalized.code);
      setApiError(normalized);
      return false;
    } finally {
      sampleTrialInFlightRef.current = false;
      setSampleLoading(false);
    }
  }

  async function handleDownloadMaa() {
    if (!scheduleResult?.schedule) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setApiError(displayError("AIC-PLAN-3004", intl("App.maaExportOffline")));
      return;
    }
    try {
      const response = await exportSchedule({
        target_format: "maa",
        source_kind: "calculator",
        layout: layout as unknown as ScheduleExportRequest["layout"],
        shifts: scheduleModelToExportShifts(scheduleResult.schedule),
        rotation_mode: scheduleResult.schedule.rotation_mode,
        execution_complete: scheduleResult.schedule.execution_complete,
        ...(scheduleResult.schedule.profile_key ? { profile_key: scheduleResult.schedule.profile_key } : {}),
        preserve_fresh_candidates: true,
        ...(scheduleResult.schedule.schedule_mode ? { schedule_mode: scheduleResult.schedule.schedule_mode } : {}),
        start_time: typeof scheduleResult.schedule.start_time === "string" && scheduleResult.schedule.start_time.trim().length > 0
          ? scheduleResult.schedule.start_time.trim()
          : DEFAULT_MANUAL_SHIFT_START_TIME,
        fiammetta_enabled: scheduleResult.schedule.shifts.some((shift) => Boolean(shift.events?.fiammetta_applied || shift.events?.fiammetta_target)),
        ...(scheduleResult.schedule.dorm_locks?.length ? { dorm_locks: scheduleResult.schedule.dorm_locks } : {}),
        options: {
          ...(userSettings.generateMaaPresetQueues ? { generate_preset_queues: true } : {}),
          strict_operator_order: userSettings.strictMaaOperatorOrder,
          allow_replacement_sort: userSettings.allowReplacementOperatorSort,
        },
      });
      if (!response.maa_document) {
        throw new Error("Schedule export response missing MAA document.");
      }
      const { downloadJson } = await import("./download");
      downloadJson("arknights-infra-schedule-maa.json", response.maa_document);
      return response.lossy_notes;
    } catch (error) {
      const offline = (typeof navigator !== "undefined" && navigator.onLine === false)
        || (error instanceof ApiClientError && Boolean(error.isNetworkError))
        || (!(error instanceof ApiClientError) && error instanceof TypeError);
      setApiError(
        offline
          ? displayError("AIC-PLAN-3004", intl("App.maaExportOffline"))
          : toDisplayError(error, intl("App.theScheduleRequestFailedTryAgainLater")),
      );
    }
  }

  function handleSwapCalculatorOperators(row: RoomRow, firstSlotIndex: number, secondSlotIndex: number) {
    if (row.group !== "trading" && row.group !== "manufacture") return;
    const target = scheduleResult;
    if (!target || firstSlotIndex === secondSlotIndex) return;
    setScheduleDisplayOverrides((current) => {
      const existing = current[target.diagnosticId] ?? {};
      const currentShiftRooms = existing.roomSlots?.[activeShift] ?? {};
      const shiftModel = target.schedule.shifts[activeShift];
      const baseRoom = shiftModel?.rooms.find((candidate) => candidate.room_id === row.roomId);
      const baseSlots = currentShiftRooms[row.roomId] ?? baseRoom?.slots;
      if (!baseSlots || !baseSlots[firstSlotIndex]?.operator || !baseSlots[secondSlotIndex]?.operator) return current;
      const nextSlots = structuredClone(baseSlots);
      [nextSlots[firstSlotIndex], nextSlots[secondSlotIndex]] = [
        nextSlots[secondSlotIndex]!,
        nextSlots[firstSlotIndex]!,
      ];
      return {
        ...current,
        [target.diagnosticId]: {
          ...existing,
          roomSlots: {
            ...(existing.roomSlots ?? {}),
            [activeShift]: {
              ...currentShiftRooms,
              [row.roomId]: nextSlots,
            },
          },
        },
      };
    });
  }

  async function handleDownloadScheduleImage() {
    if (!scheduleResult?.schedule?.shifts?.length) throw new Error("Schedule result is not ready");
    const { downloadScheduleImage } = await import("./schedule-image");
    const board = document.querySelector<HTMLElement>("[data-plan-board]");
    if (!board) throw new Error("Schedule board is not ready");
    await downloadScheduleImage(board, `arknights-infra-schedule-shift-${activeShift + 1}.png`);
  }

  const personalEvalDepsKey = useMemo(
    () => canonicalJsonStringify([
      layout,
      operbox,
      manualShiftDurations,
      manualShiftStartTime,
      manualScheduleMode,
      manualFiammettaEnabled,
    ]),
    [layout, manualFiammettaEnabled, manualScheduleMode, manualShiftDurations, manualShiftStartTime, operbox],
  );
  useEffect(() => {
    const synced = syncManualEvaluationContext(personalManualEvalGuardRef.current, personalEvalDepsKey);
    if (synced || personalManualEvalGuardRef.current.contextRevision !== lastPersonalEvalRevisionRef.current) {
      lastPersonalEvalRevisionRef.current = personalManualEvalGuardRef.current.contextRevision;
      setManualEvaluationPending(false);
    }
  }, [personalEvalDepsKey]);

  async function evaluateManualScheduleFromPage(input: {
    draft: ManualScheduleDraft;
    layout?: BaseBlueprint;
    operbox?: OperBoxEntry[];
    cycles?: number | null;
    evaluationKey?: string;
    persistCache?: boolean;
  }): Promise<ManualPlanResult | void> {
    const { assembleNativeManualPlanResult } = await import("./manual-plan-result");
    if (input.persistCache === false) {
      return assembleNativeManualPlanResult({
        draft: input.draft,
        layout: input.layout ?? layout,
        operbox: input.operbox ?? operbox,
        cycles: input.cycles,
        evaluationKey: input.evaluationKey,
      });
    }
    if (manualEvaluationPending) return;
    const token = beginManualEvaluation(personalManualEvalGuardRef.current);
    setManualEvaluationPending(true);
    try {
      const result = await assembleNativeManualPlanResult({
        draft: input.draft,
        layout: input.layout ?? layout,
        operbox: input.operbox ?? operbox,
        cycles: input.cycles,
        evaluationKey: input.evaluationKey,
      });
      if (!canCommitManualEvaluation(personalManualEvalGuardRef.current, token)) {
        return undefined;
      }
      setManualPlanResult(result);
      try {
        persistManualEvaluationCache(window.localStorage, result);
      } catch {
        // The in-memory result remains available for the current workbench session.
      }
      return result;
    } catch (error) {
      if (!canCommitManualEvaluation(personalManualEvalGuardRef.current, token)) {
        return undefined;
      }
      throw error;
    } finally {
      if (
        personalManualEvalGuardRef.current.latestSeq === token.seq
        && personalManualEvalGuardRef.current.version === token.version
        && personalManualEvalGuardRef.current.contextRevision === token.contextRevision
      ) {
        setManualEvaluationPending(false);
      }
    }
  }

  async function evaluatePaperManualScheduleFromPage(input: {
    draft: ManualScheduleDraft;
    layout?: BaseBlueprint;
    operbox?: OperBoxEntry[];
    cycles?: number | null;
    evaluationKey?: string;
    persistCache?: boolean;
  }): Promise<ManualPlanResult | void> {
    const { assemblePaperManualPlanResult } = await import("./manual-plan-result");
    if (input.persistCache === false) {
      return assemblePaperManualPlanResult({
        draft: input.draft,
        layout: input.layout ?? layout,
        operbox: input.operbox ?? operbox,
        cycles: input.cycles,
        evaluationKey: input.evaluationKey,
      });
    }
    if (manualEvaluationPending) return;
    const token = beginManualEvaluation(personalManualEvalGuardRef.current);
    setManualEvaluationPending(true);
    try {
      const result = await assemblePaperManualPlanResult({
        draft: input.draft,
        layout: input.layout ?? layout,
        operbox: input.operbox ?? operbox,
        cycles: input.cycles,
        evaluationKey: input.evaluationKey,
      });
      if (!canCommitManualEvaluation(personalManualEvalGuardRef.current, token)) {
        return undefined;
      }
      setManualPlanResult(result);
      try {
        persistManualEvaluationCache(window.localStorage, result);
      } catch {
        // The in-memory result remains available for the current workbench session.
      }
      return result;
    } catch (error) {
      if (!canCommitManualEvaluation(personalManualEvalGuardRef.current, token)) {
        return undefined;
      }
      throw error;
    } finally {
      if (
        personalManualEvalGuardRef.current.latestSeq === token.seq
        && personalManualEvalGuardRef.current.version === token.version
        && personalManualEvalGuardRef.current.contextRevision === token.contextRevision
      ) {
        setManualEvaluationPending(false);
      }
    }
  }

  function restoreManualEvaluation(result: ManualPlanResult) {
    setManualPlanResult(result);
  }

  function clearManualEvaluation() {
    invalidateManualEvaluation(personalManualEvalGuardRef.current, { bumpContextRevision: true });
    lastPersonalEvalRevisionRef.current = personalManualEvalGuardRef.current.contextRevision;
    setManualPlanResult(null);
    setManualEvaluationPending(false);
    try {
      clearManualEvaluationCache(window.localStorage);
    } catch {
      // Local storage can be unavailable while the in-memory state is still cleared.
    }
  }

  function openManualScheduleDraft(draft: ManualScheduleDraft) {
    invalidateManualEvaluation(personalManualEvalGuardRef.current, { bumpContextRevision: true });
    prevPersonalManualDraftRef.current = draft;
    setPendingManualDraftReplacement(null);
    setPendingManualReplaceLegacy(false);
    clearManualEvaluation();
    setManualShiftDurations(draft.shifts.map((shift) => shift.durationHours));
    setManualShiftStartTime(draft.startTime);
    setManualScheduleMode(draft.scheduleMode);
    setManualFiammettaEnabled(draft.fiammettaEnabled);
    setManualDraftHandoff(draft);
    try {
      window.localStorage.setItem(MANUAL_SCHEDULE_STORAGE_KEY, JSON.stringify(draft));
    } catch {
      // The manual page remains usable; it will surface its existing storage warning.
    }
    navigateToPage("manual");
  }

  function confirmManualDraftReplacement() {
    if (!pendingManualDraftReplacement) return;
    openManualScheduleDraft(pendingManualDraftReplacement);
  }

  /**
   * 本地校验失败时既要记下错误，也要让活动面板走一次 error 生命周期——
   * 面板只在 loading 由 true 变 false 时展示错误，直接 return 不会弹窗。
   */
  function rejectBeforeSubmit(error: DisplayError) {
    setApiError(error);
    setPlanSubmissionSeq((current) => current + 1);
    setLoading(true);
    queueMicrotask(() => setLoading(false));
    return false;
  }

  async function handleEditManualSchedule() {
    if (!scheduleResult) {
      navigateToPage("manual");
      return;
    }
    const {
      DEFAULT_MANUAL_SHIFT_START_TIME,
      createManualScheduleDraftFromScheduleModel,
      inspectManualScheduleStorage,
      manualScheduleDraftContentEqual,
      reconcileManualScheduleDraft,
    } = await import("./manual-schedule");
    // 时长优先取求解器返回的每班时长；缺失时按换班方式的预设时长兜底。
    const resultDurations = scheduleResult.schedule.shifts
      .map((shift) => shift.duration_hours)
      .filter((duration) => Number.isFinite(duration) && duration > 0);
    const durations = resultDurations.length ? resultDurations : rotationDurations(activeRotationProfile);
    // 手动排班只接受 24/36/48 小时周期，与生成排班时的校验口径一致。
    const cycleHours = durations.reduce((sum: number, hours: number) => sum + hours, 0);
    if (!ALLOWED_CYCLE_HOURS.includes(Math.round(cycleHours) as (typeof ALLOWED_CYCLE_HOURS)[number])) {
      rejectBeforeSubmit(displayError(
        "AIC-REQ-1001",
        intl("App.rotationCycleInvalidSummary", { allowed: ALLOWED_CYCLE_HOURS.join(" / ") }),
      ));
      return;
    }
    // auto_rotation 转为可编辑定时草稿；其余情况每班等长 → 顺序轮换，不等长 → 自定义时间区间。
    const equalDurations = durations.every((duration) => Math.abs(duration - durations[0]!) < 0.000_001);
    const timingOverride = scheduleResult.schedule.rotation_mode === "auto_rotation"
      ? {
          scheduleMode: "period" as const,
          startTime: scheduleResult.schedule.start_time ?? DEFAULT_MANUAL_SHIFT_START_TIME,
        }
      : equalDurations
        ? { scheduleMode: "sequential" as const }
        : { scheduleMode: "period" as const, startTime: DEFAULT_MANUAL_SHIFT_START_TIME };
    const draft = reconcileManualScheduleDraft(createManualScheduleDraftFromScheduleModel({
      layout,
      schedule: scheduleResult.schedule,
      fiammettaEnabled: effectiveFiammettaEnabled,
      timingOverride,
      source: {
        kind: "calculator",
        variant: displayBaseline && scheduleVariant === "trial"
          ? "progression-adjusted"
          : "baseline",
        createdAt: new Date().toISOString(),
      },
    }), layout, operbox);

    const inspected = inspectManualScheduleStorage(window.localStorage);
    if (inspected.kind === "legacy_incompatible") {
      setPendingManualReplaceLegacy(true);
      setPendingManualDraftReplacement(draft);
      return;
    }
    if (inspected.kind === "valid" && !manualScheduleDraftContentEqual(inspected.draft, draft)) {
      setPendingManualReplaceLegacy(false);
      setPendingManualDraftReplacement(draft);
      return;
    }

    openManualScheduleDraft(draft);
  }

  function clearIssueState() {
    setIssueDraftKind("room_issue");
    setIssueDraftRow(null);
    setIssueDraftNote("");
    setIssueOpen(false);
    setFeedbackResult(null);
  }

  function handleMarkIssue(row: RoomRow) {
    if (feedbackDisabledForSampleBox) return;
    setIssueDraftKind("room_issue");
    setIssueDraftRow(row);
    setIssueDraftNote("");
    setFeedbackResult(null);
    setIssueOpen(true);
  }

  function handlePerformanceIssue() {
    if (feedbackDisabledForSampleBox) return;
    if (!canonicalResult?.diagnosticId) return;
    setIssueDraftKind("performance_issue");
    setIssueDraftRow(null);
    setIssueDraftNote(intl("App.thisSolveTookNoticeablyLongerThanExpected"));
    setFeedbackResult(null);
    setIssueOpen(true);
  }

  async function handleSaveIssue() {
    if (!issueDraftNote.trim() || (issueDraftKind === "room_issue" && !issueDraftRow)) return;
    if (!canonicalResult?.diagnosticId) {
      setApiError(displayError("AIC-FEEDBACK-4001", intl("App.generateAScheduleBeforeSubmittingAnIssue")));
      return;
    }
    if (!operbox || boxSource === "sample") {
      setApiError(displayError("AIC-FEEDBACK-4001", intl("Common.personalBoxRequired")));
      return;
    }

    const environment = intl("App.environmentDetails", { duration: Math.round(canonicalResult.durationMs), shift: activeShift + 1, rotation: rotationKey, layout: preset.label });
    const note = `${issueDraftNote.trim()}\n\n[${intl("App.environment")}] ${environment}`;
    const autoHours = canonicalResult.schedule.rotation_mode === "auto_rotation"
      ? canonicalResult.schedule.auto_metadata?.timing?.shift_hours
      : undefined;
    const reproductionRotation: RotationTiming = autoHours?.length === 2
      ? { topology: "auto", shift_hours: autoHours }
      : isCustomRotationKey(rotationKey)
        ? decodeSubmittableRotationKey(rotationKey) ?? toRotationTiming(customRotation)
        : activeRotationProfile;
    const reproduction = {
      layout: structuredClone(layout),
      operbox: normalizeOperboxEntries(operbox),
      rotation: reproductionRotation,
      fiammettaEnabled: effectiveFiammettaEnabled,
      sourceType: boxSource,
    };

    setFeedbackSaving(true);
    setApiError(null);
    try {
      let response: FeedbackData;
      if (issueDraftKind === "performance_issue") {
        response = await saveFeedback({
          kind: "performance_issue",
          diagnosticId: canonicalResult.diagnosticId,
          note,
          consent: true,
          reproduction,
        });
      } else {
        const row = issueDraftRow;
        if (!row) return;
        response = await saveFeedback({
          kind: "room_issue",
          diagnosticId: canonicalResult.diagnosticId,
          room: {
            id: row.roomId,
            title: row.title,
            group: row.group,
            operators: row.operators,
          },
          note,
          consent: true,
          reproduction,
        });
      }
      setFeedbackResult(response);
      setIssueOpen(false);
      setIssueDraftKind("room_issue");
      setIssueDraftRow(null);
      setIssueDraftNote("");
    } catch (error) {
      const normalized = toDisplayError(error, intl("App.couldNotSaveFeedbackTryAgainLater"));
      setApiError(normalized);
    } finally {
      setFeedbackSaving(false);
    }
  }

  function handleCancelIssue() {
    setIssueOpen(false);
    setIssueDraftKind("room_issue");
    setIssueDraftRow(null);
    setIssueDraftNote("");
  }

  function clearPlanResult() {
    workspaceMutationEpochRef.current += 1;
    commitCanonicalResult(null);
    setUpgradeSimulationOpen(false);
    setActiveShift(0);
    clearIssueState();
  }

  function handleFiammettaEnabledChange(enabled: boolean) {
    setFiammettaEnabled(enabled);
    clearPlanResult();
  }

  /** 换班方式（含自定义时长）变化后，旧结果已失效，等待重新求解。 */
  function handleRotationKeyChange(next: string) {
    if (next === rotationKey) return;
    showResultClearNotice(intl("components_RotationSettings.rotation"));
    setRotationKey(next);
    clearPlanResult();
  }

  /** 自定义时长变化：编码回 rotationKey，同样清空旧结果。 */
  function handleCustomRotationChange(next: CustomRotation) {
    const key = encodeRotationKey(toRotationTiming(next));
    if (key === rotationKey) return;
    showResultClearNotice(intl("components_RotationSettings.rotation"));
    setRotationKey(key);
    clearPlanResult();
  }

  function handleUserSettingsChange(nextSettings: UserSettings) {
    setUserSettings(nextSettings);
    window.dispatchEvent(new CustomEvent(USER_SETTINGS_CHANGED_EVENT, { detail: nextSettings }));
    try {
      persistUserSettings(window.localStorage, nextSettings);
    } catch {
      // Keep the setting active for this session if storage is unavailable.
    }
  }

  function applyPartialLocalLayoutEdit(patch: (layout: BaseBlueprint) => BaseBlueprint): BaseBlueprint {
    const next = applyLocalLayoutPatch({ layout, layoutSource, localLayoutBackup }, patch, defaultLayout);
    setLayout(next.layout);
    setLayoutSource(next.layoutSource);
    setLocalLayoutBackup(next.localLayoutBackup);
    setLayoutDirty(true);
    clearPlanResult();
    return next.layout;
  }

  function applyProductChange(change: ProductChange) {
    applyPartialLocalLayoutEdit((current) => layoutWithProductChange(current, change));
  }

  function productChangeLabel(change: ProductChange) {
    if (change.type === "factory") {
      const key = { gold: "pureGold", battle_record: "battleRecord", originium: "originiumShard", all: "recipe" } as const;
      return intl(`components_CompactScheduleView.${key[change.recipe]}`);
    }
    return intl(change.order === "gold" ? "components_CompactScheduleView.lmdOrder" : "components_CompactScheduleView.originiumOrder");
  }

  function showResultClearNotice(label: string | undefined) {
    if (resultClearWarningDismissed || !canonicalResult) return;
    setResultClearNotice(label ? (intl("App.changedTo", { label: label })) : (intl("App.settingsChanged")));
  }

  function requestProductChange(change: ProductChange) {
    showResultClearNotice(productChangeLabel(change));
    applyProductChange(change);
  }

  function requestScheduleProductChange(change: ProductChange) {
    if (loading || pendingProductChange) return;
    if (!canonicalResult) {
      requestProductChange(change);
      return;
    }
    setResultClearNotice(null);
    setPendingProductChange(change);
  }

  async function confirmScheduleProductChange() {
    if (!pendingProductChange || loading) return;
    const nextLayout = applyPartialLocalLayoutEdit(
      (current) => layoutWithProductChange(current, pendingProductChange)
    );
    try {
      await runPlanForLayout(nextLayout);
    } finally {
      setPendingProductChange(null);
    }
  }

  function dismissResultClearWarning() {
    setResultClearWarningDismissed(true);
    setResultClearNotice(null);
    try {
      window.localStorage.setItem(RESULT_CLEAR_WARNING_DISMISSED_KEY, "1");
    } catch {
      // The current session can still honor the preference when storage is unavailable.
    }
  }

  function restoreResultClearWarning() {
    setResultClearWarningDismissed(false);
    try {
      window.localStorage.removeItem(RESULT_CLEAR_WARNING_DISMISSED_KEY);
    } catch {
      // The in-memory preference has already been restored.
    }
  }

  function handlePresetSelect(nextPreset: PresetDef) {
    showResultClearNotice(intl("App.layout", { label: nextPreset.label }));
    setPreset(nextPreset);
    setLayout(buildBlueprint(nextPreset));
    setLayoutDirty(true);
    setLayoutSource("local");
    setLocalLayoutBackup(null);
    clearPlanResult();
  }

  function handleManualImportedLayout(nextLayout: BaseBlueprint) {
    clearManualEvaluation();
    setLayout(normalizeRecycleRoomInLayout(nextLayout));
    setPreset(PRESETS.find((candidate) => candidate.label === nextLayout.template) ?? preset);
    setLayoutDirty(true);
    setLayoutSource("local");
    setLocalLayoutBackup(null);
    clearPlanResult();
  }

  function handleFactoryRecipeChange(roomId: string, recipe: FactoryRecipe) {
    requestProductChange({ type: "factory", roomId, recipe });
  }

  function handleTradeOrderChange(roomId: string, order: TradeOrder) {
    requestProductChange({ type: "trade", roomId, order });
  }

  function handleScheduleFactoryRecipeChange(roomId: string, recipe: FactoryRecipe) {
    requestScheduleProductChange({ type: "factory", roomId, recipe });
  }

  function handleScheduleTradeOrderChange(roomId: string, order: TradeOrder) {
    requestScheduleProductChange({ type: "trade", roomId, order });
  }

  function handleManualSetupProductChange(shiftIndex: number, roomId: string, product: RoomProduct) {
    manualProductChangeToken.current += 1;
    const target = isManualPosterSetup ? "poster" : "personal";
    setManualProductChangeRequest({
      shiftIndex,
      roomId,
      product,
      token: manualProductChangeToken.current,
      target,
      ...(target === "poster" ? { posterEpoch: posterWorkingCopyEpochRef.current } : {}),
    });
  }

  function handleScheduleDroneTargetChange(row: RoomRow) {
    const target = scheduleResult;
    if (!target) return;
    const room = layout.rooms.find((candidate) => candidate.id === row.roomId);
    if (!room || (room.kind !== "trade_post" && room.kind !== "factory")) return;
    setManualDroneShifts((current) => ({ ...current, [activeShift]: true }));
    setScheduleDisplayOverrides((current) => {
      const existing = current[target.diagnosticId] ?? {};
      const currentTarget = existing.droneTargets && activeShift in existing.droneTargets
        ? existing.droneTargets[activeShift]
        : target.schedule.shifts[activeShift]?.events?.drone_target_room_id ?? null;
      const nextTarget = currentTarget === room.id ? null : room.id;
      return {
        ...current,
        [target.diagnosticId]: {
          ...existing,
          droneTargets: {
            ...(existing.droneTargets ?? {}),
            [activeShift]: nextTarget,
          },
        },
      };
    });
  }

  function handleManualDroneAllocation() {
    setManualDroneShifts((current) => ({ ...current, [activeShift]: true }));
  }

  function handleAutoDroneAllocation() {
    const target = scheduleResult;
    setManualDroneShifts((current) => ({ ...current, [activeShift]: false }));
    if (!target) return;
    setScheduleDisplayOverrides((current) => {
      const existing = current[target.diagnosticId];
      if (!existing?.droneTargets || !(activeShift in existing.droneTargets)) return current;
      const nextDroneTargets = { ...existing.droneTargets };
      delete nextDroneTargets[activeShift];
      return {
        ...current,
        [target.diagnosticId]: {
          ...existing,
          droneTargets: nextDroneTargets,
        },
      };
    });
  }

  function handleRoomLevelChange(roomId: string, level: number) {
    applyPartialLocalLayoutEdit((current) => updateRoomLevel(current, roomId, level));
  }

  async function handleManualPosterLayoutFile(file: File, signal?: AbortSignal) {
    const epoch = posterWorkingCopyEpochRef.current;
    const routeKey = currentPosterRouteKey();
    if (!posterWorkingCopyActiveRef.current) return;
    const controller = new AbortController();
    posterImportAbortRef.current?.abort();
    posterImportAbortRef.current = controller;
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    try {
      const parsed = parseLayoutJson(JSON.parse(await file.text()));
      if (!parsed) throw new Error(intl("App.invalidLayoutFileCheckRoomNamesTypesAndFacility"));
      controller.signal.throwIfAborted();
      if (
        !posterWorkingCopyActiveRef.current
        || posterWorkingCopyEpochRef.current !== epoch
        || currentPosterRouteKey() !== routeKey
      ) return;
      bumpPosterContextRevision();
      setManualPosterLayout(parsed);
      setInputError(null);
    } catch (error) {
      if (
        controller.signal.aborted
        || !posterWorkingCopyActiveRef.current
        || posterWorkingCopyEpochRef.current !== epoch
        || currentPosterRouteKey() !== routeKey
      ) {
        if (signal?.aborted) throw error;
        return;
      }
      setInputErrorCode("AIC-LAYOUT-1201");
      throw new Error(localize_App.text(locale, "additional4", { choice3: ((error instanceof Error) ? ("yes") : ("no")), value4: (((error instanceof Error)) ? (String(error.message)) : ("")) }), { cause: error });
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      if (posterImportAbortRef.current === controller) posterImportAbortRef.current = null;
    }
  }

  async function handleLayoutFile(file: File, signal?: AbortSignal) {
    try {
      const parsed = parseLayoutJson(JSON.parse(await file.text()));
      if (!parsed) throw new Error(intl("App.invalidLayoutFileCheckRoomNamesTypesAndFacility"));
      signal?.throwIfAborted();
      setLayout(parsed);
      setLayoutDirty(true);
      setLayoutSource("local");
      setLocalLayoutBackup(null);
      clearPlanResult();
      setInputError(null);
    } catch (error) {
      if (signal?.aborted) throw error;
      setInputErrorCode("AIC-LAYOUT-1201");
      throw new Error(localize_App.text(locale, "additional4", { choice3: ((error instanceof Error) ? ("yes") : ("no")), value4: (((error instanceof Error)) ? (String(error.message)) : ("")) }), { cause: error });
    }
  }

  useEffect(() => {
    if (!hasRestoredSession || websiteSessionPending || onboardingEntryChecked.current) return;
    onboardingEntryChecked.current = true;
    if (websiteSession || onboardingPreference !== "active") return;
    try {
      if (window.localStorage.getItem(ONBOARDING_OPENED_STORAGE_KEY) === "1") return;
      window.localStorage.setItem(ONBOARDING_OPENED_STORAGE_KEY, "1");
    } catch {
      onboardingEntryChecked.current = true;
    }
    if (!websiteAuthDialogOpen) setOnboardingOpen(true);
  }, [hasRestoredSession, websiteSessionPending, websiteSession, onboardingPreference, websiteAuthDialogOpen]);

  useEffect(() => {
    if (!hasRestoredSession) return;
    const visitedPage = ONBOARDING_VISIT_PAGES.find(visitPage => visitPage === page);
    if (!visitedPage || onboardingVisits.includes(visitedPage)) return;
    const next = [...onboardingVisits, visitedPage];
    setOnboardingVisits(next);
    try {
      window.localStorage.setItem(ONBOARDING_VISITS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      return;
    }
  }, [hasRestoredSession, page, onboardingVisits]);

  useEffect(() => {
    if (!hasRestoredSession || onboardingPreference === "dismissed" || onboardingPreference === "finished" || onboardingCompletedCount !== ONBOARDING_TASK_COUNT) return;
    setOnboardingOpen(false);
    setOnboardingPreference("finished");
    try {
      window.localStorage.setItem(ONBOARDING_STORAGE_KEY, ONBOARDING_FINISHED_VALUE);
    } catch {
      return;
    }
  }, [hasRestoredSession, onboardingPreference, onboardingCompletedCount]);

  function persistOnboardingPreference(value: "completed" | "dismissed") {
    try {
      window.localStorage.setItem(
        ONBOARDING_STORAGE_KEY,
        value === "completed" ? ONBOARDING_COMPLETED_VALUE : ONBOARDING_DISMISSED_VALUE,
      );
      setOnboardingPreference(value);
      return true;
    } catch {
      if (value === "completed") setOnboardingPreference(value);
      return false;
    }
  }

  function dismissOnboarding() {
    return persistOnboardingPreference("dismissed");
  }

  function completeOnboarding() {
    if (onboardingPreference === "dismissed" || onboardingPreference === "finished") return;
    persistOnboardingPreference("completed");
  }

  function openSetup(mode: "calculator" | "manual" = "calculator") {
    reopenPosterSetupOnMountRef.current = false;
    setSetupMode(mode);
    setSetupOpen(true);
  }

  function handleSetupOpenChange(next: boolean) {
    reopenPosterSetupOnMountRef.current = false;
    setSetupOpen(next);
    if (!next) {
      personalMaaAbortRef.current?.abort();
      personalMaaAbortRef.current = null;
      setInputError(null);
    }
  }

  function closeSetup() {
    reopenPosterSetupOnMountRef.current = false;
    personalMaaAbortRef.current?.abort();
    personalMaaAbortRef.current = null;
    setInputError(null);
    setSetupOpen(false);
  }

  const cancelPosterOwnedSklandMutation = useCallback(() => {
    if (!posterOwnedSklandMutationRef.current) return;
    if (sklandRoleSwitchInFlightEpochRef.current !== null || sklandSnapshotStaleRef.current) {
      beginSklandStateChange();
      setSklandScheduleSnapshot(null);
    }
    posterOwnedSklandMutationRef.current = false;
    sklandMutationEpochRef.current += 1;
    sklandRoleSwitchInFlightEpochRef.current = null;
    updateSklandSnapshotStale(false);
    setSklandBusy(false);
  }, [beginSklandStateChange, updateSklandSnapshotStale]);

  const prevManualTargetKeyRef = useRef<string | null>(manualTargetKey);
  const handlePosterTargetSwitched = useCallback((nextTargetKey: string) => {
    personalMaaAbortRef.current?.abort();
    personalMaaAbortRef.current = null;
    reopenPosterSetupOnMountRef.current = false;
    posterDocumentTokenRef.current += 1;
    cancelPosterOwnedSklandMutation();
    posterSklandSyncEpochRef.current += 1;
    posterSklandPendingNavigationRef.current = null;
    setPosterSklandLeaving(false);
    if (pendingPosterResumeRef.current && pendingPosterResumeRef.current.targetKey !== nextTargetKey) {
      pendingPosterResumeRef.current = null;
    }
    setInputError(null);
    setSetupOpen(false);
  }, [cancelPosterOwnedSklandMutation, setSetupOpen]);

  const handlePosterTargetCleared = useCallback(() => {
    reopenPosterSetupOnMountRef.current = false;
    posterDocumentTokenRef.current += 1;
    cancelPosterOwnedSklandMutation();
    pendingPosterResumeRef.current = null;
    posterSklandSyncRef.current = null;
    setPosterSklandSyncActive(false);
    posterSklandPendingNavigationRef.current = null;
    setPosterSklandLeaving(false);
    posterSklandSyncEpochRef.current += 1;
  }, [cancelPosterOwnedSklandMutation]);

  const handlePosterDocumentReplacing = useCallback(() => {
    posterDocumentTokenRef.current += 1;
    cancelPosterOwnedSklandMutation();
    posterSklandSyncEpochRef.current += 1;
    posterSklandPendingNavigationRef.current = null;
    setPosterSklandLeaving(false);
    reopenPosterSetupOnMountRef.current = false;
    pendingPosterResumeRef.current = null;
    posterSklandSyncRef.current = null;
    setPosterSklandSyncActive(false);
  }, [cancelPosterOwnedSklandMutation]);

  const handleExitPosterWorkingCopy = useCallback(() => {
    posterDocumentTokenRef.current += 1;
    cancelPosterOwnedSklandMutation();
    posterSklandSyncEpochRef.current += 1;
    posterSklandPendingNavigationRef.current = null;
    setPosterSklandLeaving(false);
    reopenPosterSetupOnMountRef.current = false;
    pendingPosterResumeRef.current = null;
    posterSklandSyncRef.current = null;
    setPosterSklandSyncActive(false);
  }, [cancelPosterOwnedSklandMutation]);

  useLayoutEffect(() => {
    const prevPage = prevAppPageRef.current;
    const prevManualTargetKey = prevManualTargetKeyRef.current;
    prevAppPageRef.current = page;
    prevManualTargetKeyRef.current = manualTargetKey;
    if (prevPage === "skland" && page !== "skland") {
      const leavingToCalculator = posterSklandPendingNavigationRef.current === "calculator";
      const activePosterSync = posterSklandSyncRef.current;
      const returnedToSamePosterTarget = (
        page === "manual"
        && !leavingToCalculator
        && Boolean(activePosterSync && manualTargetKey === activePosterSync.targetKey)
      );
      posterSklandPendingNavigationRef.current = null;
      setPosterSklandLeaving(false);
      if (activePosterSync && !returnedToSamePosterTarget) {
        cancelPosterOwnedSklandMutation();
        posterDocumentTokenRef.current += 1;
        posterSklandSyncEpochRef.current += 1;
      }
      posterSklandSyncRef.current = null;
      setPosterSklandSyncActive(false);
      if (!returnedToSamePosterTarget) {
        reopenPosterSetupOnMountRef.current = false;
        pendingPosterResumeRef.current = null;
      }
    } else if (page !== "skland" && page !== "manual") {
      posterSklandPendingNavigationRef.current = null;
      setPosterSklandLeaving(false);
      if (posterSklandSyncRef.current || posterWorkingCopyActiveRef.current || pendingPosterResumeRef.current) {
        cancelPosterOwnedSklandMutation();
        posterDocumentTokenRef.current += 1;
        posterSklandSyncEpochRef.current += 1;
      }
      posterSklandSyncRef.current = null;
      setPosterSklandSyncActive(false);
      reopenPosterSetupOnMountRef.current = false;
      pendingPosterResumeRef.current = null;
    } else if (
      page === "manual"
      && prevPage === "manual"
      && prevManualTargetKey !== null
      && prevManualTargetKey !== manualTargetKey
    ) {
      posterDocumentTokenRef.current += 1;
      const hadPosterOwnedMutation = posterOwnedSklandMutationRef.current;
      cancelPosterOwnedSklandMutation();
      if (posterSklandSyncRef.current || pendingPosterResumeRef.current || hadPosterOwnedMutation) {
        posterSklandSyncEpochRef.current += 1;
      }
      posterSklandPendingNavigationRef.current = null;
      setPosterSklandLeaving(false);
      posterSklandSyncRef.current = null;
      setPosterSklandSyncActive(false);
      reopenPosterSetupOnMountRef.current = false;
      if (pendingPosterResumeRef.current && pendingPosterResumeRef.current.targetKey !== manualTargetKey) {
        pendingPosterResumeRef.current = null;
      }
    }
    if (page !== "manual" && setupMode === "manual") {
      setSetupOpen(false);
    }
  }, [cancelPosterOwnedSklandMutation, manualTargetKey, page, setSetupOpen, setupMode]);

  useEffect(() => {
    if (!reopenPosterSetupOnMountRef.current) return;
    if (page === "manual" && isManualPosterSetup) {
      reopenPosterSetupOnMountRef.current = false;
      setSetupMode("manual");
      setSetupOpen(true);
    }
  }, [isManualPosterSetup, page, setSetupOpen]);

  function openSklandFromSetup() {
    personalMaaAbortRef.current?.abort();
    personalMaaAbortRef.current = null;
    setInputError(null);
    setSetupOpen(false);
    if (isManualPosterSetup && websiteSession) {
      const currentHref = typeof window !== "undefined"
        ? `${window.location.pathname}${window.location.search}`
        : workbenchHref("manual");
      const currentCode = manualCodeParam ?? (typeof window !== "undefined"
        ? new URLSearchParams(window.location.search).get("code")
        : null);
      const targetKey = currentCode ? `code:${currentCode}` : "local";
      const documentToken = posterDocumentTokenRef.current;
      const baseDocument = manualPosterDocumentRef.current;
      if (baseDocument && manualPosterBox) {
        const savedLayout = structuredClone(manualPosterLayout ?? baseDocument.layout);
        const savedDurations = [...(manualPosterShiftDurations ?? baseDocument.draft.shifts.map((shift) => shift.durationHours))];
        const savedStartTime = manualPosterShiftStartTime ?? (baseDocument.draft.startTime || DEFAULT_MANUAL_SHIFT_START_TIME);
        const savedScheduleMode = manualPosterScheduleMode ?? baseDocument.draft.scheduleMode;
        const savedFiammettaEnabled = manualPosterFiammettaEnabled ?? baseDocument.draft.fiammettaEnabled;
        const savedDraft = structuredClone(manualPosterDraftSnapshot ?? baseDocument.draft);
        pendingPosterResumeRef.current = {
          returnHref: currentHref || workbenchHref("manual"),
          targetKey,
          documentToken,
          document: structuredClone(baseDocument),
          box: structuredClone(manualPosterBox),
          layout: savedLayout,
          draft: savedDraft,
          shiftDurations: savedDurations,
          shiftStartTime: savedStartTime,
          scheduleMode: savedScheduleMode,
          fiammettaEnabled: savedFiammettaEnabled,
        };
      }
      const syncEpoch = ++posterSklandSyncEpochRef.current;
      posterSklandSyncRef.current = { returnHref: currentHref || workbenchHref("manual"), syncEpoch, targetKey, documentToken };
      posterSklandPendingNavigationRef.current = null;
      setPosterSklandLeaving(false);
      setPosterSklandSyncActive(true);
      posterSklandSessionOnlyRef.current = true;
    } else {
      posterSklandSyncEpochRef.current += 1;
      pendingPosterResumeRef.current = null;
      posterSklandSyncRef.current = null;
      posterSklandPendingNavigationRef.current = null;
      setPosterSklandLeaving(false);
      setPosterSklandSyncActive(false);
      posterSklandSessionOnlyRef.current = false;
    }
    navigateToPage("skland");
  }

  function handleAppPageChange(nextPage: AppPage, trigger?: HTMLElement): boolean {
    if (
      nextPage === "manual"
      && !accountCanUseCurrentBox
      && !(typeof window !== "undefined" && hasViewableLocalManualContent(window.localStorage))
    ) {
      requestWebsiteAccount("manual", trigger);
      return false;
    }
    if ((nextPage === "account" || nextPage === "billing" || nextPage === "skland") && !websiteSession) {
      requestWebsiteAccount(nextPage, trigger);
      return false;
    }
    if (nextPage === "calculator") hasRenderedCalculator.current = true;
    return true;
  }

  function requestWebsiteAccount(intent: WebsiteAuthIntent, trigger?: HTMLElement | null) {
    websiteAuthIntentRef.current = intent;
    websiteAuthReturnFocusRef.current = trigger ?? document.activeElement as HTMLElement | null;
    setWebsiteAuthResetToken(undefined);
    setWebsiteAuthDialogOpen(true);
  }

  function handleWebsiteAuthDialogOpenChange(open: boolean) {
    if (websiteAuthFocusReturnTimerRef.current !== null) {
      window.clearTimeout(websiteAuthFocusReturnTimerRef.current);
      websiteAuthFocusReturnTimerRef.current = null;
    }
    setWebsiteAuthDialogOpen(open);
    if (open) return;
    websiteAuthIntentRef.current = null;
    const trigger = websiteAuthReturnFocusRef.current;
    websiteAuthReturnFocusRef.current = null;
    websiteAuthFocusReturnTimerRef.current = window.setTimeout(() => {
      websiteAuthFocusReturnTimerRef.current = null;
      const focusTarget = trigger?.isConnected
        ? trigger
        : document.querySelector<HTMLElement>('[data-sidebar-account-trigger]');
      focusTarget?.focus();
    }, WEBSITE_AUTH_FOCUS_RETURN_DELAY_MS);
  }

  function navigateToPage(nextPage: AppPage) {
    if (!handleAppPageChange(nextPage)) return;
    return router.push(workbenchHref(nextPage));
  }

  async function handleWebsiteSessionChanged(authenticated: boolean) {
    beginSklandStateChange();
    if (!authenticated) {
      posterDocumentTokenRef.current += 1;
      posterSklandSyncEpochRef.current += 1;
      posterOwnedSklandMutationRef.current = false;
      sklandMutationEpochRef.current += 1;
      sklandRoleSwitchInFlightEpochRef.current = null;
      updateSklandSnapshotStale(false);
      setSklandBusy(false);
      posterSklandPendingNavigationRef.current = null;
      setPosterSklandLeaving(false);
      pendingPosterResumeRef.current = null;
      posterSklandSyncRef.current = null;
      setPosterSklandSyncActive(false);
      posterSklandSessionOnlyRef.current = false;
      reopenPosterSetupOnMountRef.current = false;
      setMasteryPickerRequested(false);
      websiteAuthIntentRef.current = null;
      websiteAuthReturnFocusRef.current = null;
      setWebsiteAuthDialogOpen(false);
      setUpgradeSimulationOpen(false);
      router.push(workbenchHref("calculator"));
      setSklandAccounts([]);
      setSklandActiveAccountId(null);
      setSklandBindingSummary(emptySklandBindingSummary());
      setSklandScheduleSnapshot(null);
      setSklandStatusSnapshot(null);
      setSklandError(null);
    }
    const next = await refetchWebsiteSession();
    if (authenticated && !next) throw new Error("SESSION_REFRESH_FAILED");
    if (authenticated) setWebsiteAuthResetToken(undefined);
    setWebsiteAuthReloadKey((current) => current + 1);
  }

  function handleProtectedSetup() {
    if (!websiteSession) {
      requestWebsiteAccount("setup");
      return;
    }
    openSetup();
  }

  function handleProtectedUpgradeSimulation() {
    if (!websiteSession) {
      requestWebsiteAccount("upgrade");
      return;
    }
    setUpgradeSimulationOpen(true);
  }

  function handleManualSetup() {
    reopenPosterSetupOnMountRef.current = false;
    setSetupMode("manual");
    if (!manualPosterBox && !accountCanUseCurrentBox) {
      requestWebsiteAccount("setup");
      return;
    }
    setSetupOpen(true);
  }

  function handleProtectedEditManualSchedule() {
    if (!accountCanUseCurrentBox) {
      requestWebsiteAccount("manual-edit");
      return;
    }
    handleEditManualSchedule();
  }

  function handleProtectedRun() {
    if (hasPersonalBox && !websiteSession) {
      requestWebsiteAccount("run");
      return;
    }
    if (!canRun) return;
    void handleRun();
  }

  function requireWebsiteAccountFromSetup() {
    setSetupOpen(false);
    requestWebsiteAccount("setup");
  }

  websiteIntentContinuationRef.current = (intent) => {
    if (intent === "account") return;
    if (intent === "setup") {
      setSetupOpen(true);
      return;
    }
    if (intent === "run") {
      if (cliReady) void handleRun();
      return;
    }
    if (intent === "upgrade") {
      setUpgradeSimulationOpen(true);
      return;
    }
    if (intent === "manual-edit") {
      handleEditManualSchedule();
      return;
    }
    if (intent === "manual") {
      router.push(workbenchHref("manual"));
      return;
    }
    if (intent === "mastery") {
      setMasteryPickerRequested(true);
      router.push(workbenchHref("mastery"));
      return;
    }
    router.push(workbenchHref(intent));
  };

  function useSklandSnapshotFromSetup() {
    if (sklandRoleSwitchInFlightEpochRef.current !== null || sklandSnapshotStale) return;
    posterSklandSessionOnlyRef.current = false;
    if (sklandScheduleSnapshot) applySklandSnapshot(sklandScheduleSnapshot);
  }

  function useSklandSnapshotForManualPoster() {
    if (!sklandScheduleSnapshot || sklandRoleSwitchInFlightEpochRef.current !== null || sklandSnapshotStale || !posterWorkingCopyActiveRef.current) return;
    setInputError(null);
    bumpPosterContextRevision();
    setManualPosterBox(normalizeOperboxEntries(sklandScheduleSnapshot.operbox));
  }

  function handleSklandAuthenticated(session: SklandSessionData, options?: { fromPosterSync?: boolean }) {
    const fromPosterSync = Boolean(posterSklandSyncRef.current || options?.fromPosterSync);
    const generation = beginSklandStateChange();
    sklandMutationEpochRef.current += 1;
    sklandRoleSwitchInFlightEpochRef.current = null;
    updateSklandSnapshotStale(false);
    setSklandBusy(false);
    sklandRestoreGuard.current.acceptFull(generation);
    setSklandError(null);
    applySklandSession(session, true, { fromPosterSync });
  }

  function handleRetrySklandStatus() {
    setSklandError(null);
    statusLoadingRequestRef.current = null;
    setSklandStatusReloadKey((current) => current + 1);
  }

  async function handleDeleteAllSklandData() {
    const generation = beginSklandStateChange();
    sklandRoleSwitchInFlightEpochRef.current = null;
    updateSklandSnapshotStale(false);
    setSklandBusy(true);
    setSklandError(null);
    try {
      await deleteAllSklandAccountData();
      if (!sklandRestoreGuard.current.acceptFull(generation)) return;
      const clearsBox = boxSource === "skland";
      const clearsLayout = layoutSource === "skland";
      const retainedLayout = clearsLayout
        ? localLayoutBackup ?? buildBlueprint(defaultPreset)
        : layout;
      const retainedPreset = clearsLayout
        ? resolvePreset(PRESETS.find((item) => item.label === retainedLayout.template))
        : preset;
      const retainedResult = clearsBox || clearsLayout ? null : canonicalResult;
      try {
        persistSession(window.localStorage, {
          presetLabel: retainedPreset.label,
          layout: retainedLayout,
          operbox: clearsBox ? null : operbox,
          sourceName: clearsBox ? null : fileName,
          boxSource: clearsBox ? "sample" : boxSource,
          layoutDirty: clearsLayout ? false : layoutDirty,
          layoutSource: "local",
          localLayoutBackup: null,
          rotationProfile: activeRotationProfile,
          rotationSelection: rotationKey,
          customRotation,
          result: retainedResult,
          activeShift: retainedResult ? activeShift : 0,
        });
      } catch {
        clearLocalProductData(window.localStorage);
        setStorageNotice(displayError(
          "AIC-LOCAL-7001",
          intl("App.theBrowserCouldNotRetainImportedDataSeparatelyThe")
        ));
      }
      setSklandAccounts([]);
      setSklandActiveAccountId(null);
      setSklandBindingSummary(emptySklandBindingSummary());
      setSklandScheduleSnapshot(null);
      setSklandStatusSnapshot(null);
      if (clearsBox) {
        workspaceMutationEpochRef.current += 1;
        setOperbox(null);
        setFileName(null);
        setBoxSource("sample");
        commitCanonicalResult(null);
        setActiveShift(0);
      }
      if (clearsLayout) {
        workspaceMutationEpochRef.current += 1;
        setPreset(retainedPreset);
        setLayout(retainedLayout);
        setLayoutSource("local");
        setLocalLayoutBackup(null);
        setLayoutDirty(false);
        commitCanonicalResult(null);
        setActiveShift(0);
      }
      clearIssueState();
    } catch (error) {
      if (!sklandRestoreGuard.current.isCurrent(generation)) return;
      setSklandError(toDisplayError(error, intl("App.couldNotDeleteSklandDataTryAgainLater")));
      throw error;
    } finally {
      if (sklandRestoreGuard.current.isCurrent(generation)) setSklandBusy(false);
    }
  }

  function handleClearLocalData() {
    try {
      clearLocalProductData(window.localStorage, [ONBOARDING_STORAGE_KEY, MANUAL_SCHEDULE_STORAGE_KEY, MOOD_STORAGE_KEY]);
      skipNextPersistence.current = true;
      setPreset(defaultPreset);
      setLayout(buildBlueprint(defaultPreset));
      setOperbox(null);
      setFileName(null);
      setBoxSource("sample");
      setManualShiftDurations([...DEFAULT_MANUAL_SHIFT_DURATIONS]);
      setManualShiftStartTime(DEFAULT_MANUAL_SHIFT_START_TIME);
      setManualScheduleMode("sequential");
      setManualFiammettaEnabled(false);
      setManualDraftHandoff(null);
      clearManualEvaluation();
      setLayoutDirty(false);
      setLayoutSource("local");
      setLocalLayoutBackup(null);
      setRotationKey(DEFAULT_ROTATION_PROFILE);
      setSupportCombinationsEnabled(false);
      setFiammettaEnabled(false);
      workspaceMutationEpochRef.current += 1;
      commitCanonicalResult(null);
      setActiveShift(0);
      setResultClearWarningDismissed(false);
      setOnboardingPreference("active");
      setStorageNotice(null);
      clearIssueState();
      posterDocumentTokenRef.current += 1;
      posterSklandSyncEpochRef.current += 1;
      posterOwnedSklandMutationRef.current = false;
      sklandMutationEpochRef.current += 1;
      sklandRoleSwitchInFlightEpochRef.current = null;
      updateSklandSnapshotStale(false);
      setSklandBusy(false);
      posterSklandPendingNavigationRef.current = null;
      setPosterSklandLeaving(false);
      pendingPosterResumeRef.current = null;
      posterSklandSyncRef.current = null;
      setPosterSklandSyncActive(false);
      reopenPosterSetupOnMountRef.current = false;
      personalMaaAbortRef.current?.abort();
      personalMaaAbortRef.current = null;
      setSetupOpen(false);
      router.push(workbenchHref("calculator"));
    } catch {
      setStorageNotice(displayError("AIC-LOCAL-7001", intl("App.theBrowserCouldNotClearLocalDataCheckSite")));
    }
  }

  async function handleRetry() {
    if (planRetryCountdown > 0) return;
    if (progressionAdjustmentActivity.active && progressionAdjustmentTask.pollStopped) {
      setProgressionAdjustmentActivity((current) => ({ ...current, loading: true, error: null }));
      progressionAdjustmentTask.resume();
      return;
    }
    if (apiError?.code === "AIC-PLAN-3001") {
      await runPlanForLayout(layout, true);
      return;
    }
    if (canRun) {
      await handleRun();
      return;
    }
    try {
      const health = await getHealth();
      setCliReady(health.plannerReady);
      setTaskQueueEnabled(Boolean(health.taskQueue?.enabled));
      setApiError(
        health.plannerReady
          ? null
          : displayError("AIC-PLAN-3001", intl("App.theSchedulingServiceIsTemporarilyUnavailableTryAgainLater"), true)
      );
    } catch (error) {
      setApiError(toDisplayError(error, intl("App.theSchedulingServiceIsTemporarilyUnavailableTryAgainLater")));
    }
  }

  const statusError = inputError && !setupOpen
    ? displayError(inputErrorCode, inputError)
    : apiError ?? storageNotice;
  const progressionAdjustmentPollError = progressionAdjustmentActivity.active
    && progressionAdjustmentTask.pollStopped
    && progressionAdjustmentTask.error
    ? displayError(
      progressionAdjustmentTask.errorCode ?? "AIC-PLAN-3004",
      progressionAdjustmentTask.error,
      true,
      progressionAdjustmentTask.diagnosticId
        ? { diagnosticId: progressionAdjustmentTask.diagnosticId }
        : undefined,
    )
    : null;
  const activity = usePlanActivity({
    loading: progressionAdjustmentActivity.active
      ? progressionAdjustmentActivity.loading && !progressionAdjustmentTask.pollStopped
      : loading,
    submissionSeq: progressionAdjustmentActivity.active ? 0 : planSubmissionSeq,
    error: progressionAdjustmentActivity.active
      ? progressionAdjustmentPollError ?? progressionAdjustmentActivity.error
      : statusError,
    completed: progressionAdjustmentActivity.active ? progressionAdjustmentActivity.completed : planTask.status === "done",
    completedSchedule: progressionAdjustmentActivity.active ? progressionAdjustmentActivity.schedule : planTask.result?.schedule,
    completedDescription: !progressionAdjustmentActivity.active && planTask.result?.schedule.rotation_mode === "auto_rotation"
      ? intl("components_ui_live_activity.autoQueueResultReady")
      : undefined,
    kind: progressionAdjustmentActivity.active ? "progression-adjustment" : "schedule",
    queued: progressionAdjustmentActivity.active
      ? progressionAdjustmentActivity.loading && (
          progressionAdjustmentTask.status === "buffered"
          || progressionAdjustmentTask.status === "pending"
        )
      : loading && (
        planTask.status === "buffered"
        || planTask.status === "pending"
        || planTask.pollStopped
      ),
    queuePosition: progressionAdjustmentActivity.active ? progressionAdjustmentTask.queuePosition : planTask.queuePosition,
    etaSeconds: progressionAdjustmentActivity.active ? progressionAdjustmentTask.etaSeconds : planTask.etaSeconds,
    buffered: progressionAdjustmentActivity.active ? progressionAdjustmentTask.status === "buffered" : planTask.status === "buffered",
  });
  useEffect(() => {
    if (page !== "calculator" || !scheduleResult?.schedule) return;
    let cancelled = false;
    let cancelPreload: (() => void) | undefined;
    void import("@/schedule-portrait-preload").then((module) => {
      if (!cancelled) cancelPreload = module.scheduleNextShiftPortraitPreload(scheduleResult.schedule, activeShift);
    });
    return () => {
      cancelled = true;
      cancelPreload?.();
    };
  }, [activeShift, page, scheduleResult?.schedule]);
  const animateEmptyScheduleEntrance = page === "calculator" && hasRenderedCalculator.current;
  const healthOperators = useMemo(() => boxSource === "skland"
    ? sklandStatusSnapshot && sklandStatusSnapshot.player.uid === activeSklandAccount?.selectedUid
      ? { items: sklandStatusSnapshot.operators, source: "skland" as const } : undefined
    : accountCanUseCurrentBox && operbox ? { items: operbox, source: boxSource } : undefined,
  [accountCanUseCurrentBox, activeSklandAccount?.selectedUid, boxSource, operbox, sklandStatusSnapshot]);
  const inventoryIdentityKey = JSON.stringify([websiteUserId, sklandActiveAccountId, activeSklandAccount?.selectedUid ?? null]);
  const trainingOperators = activeSklandAccount && sklandStatusSnapshot?.player.uid === activeSklandAccount.selectedUid
    ? sklandStatusSnapshot.operators
    : [];
  const workbenchContext = {
    inventory: {
      identityKey: inventoryIdentityKey,
      pending: websiteSessionPending || !hasRestoredSession,
    },
    healthOperators,
    calculator: {
      layout,
      result: displayCanonical,
      scheduleResult,
      activeShift,
      rows,
      closestComparison,
      resultClearNotice,
      feedbackResult,
      operbox,
      loading,
      canRun,
      runCooldownSeconds: planRetryCountdown,
      runOutcome: apiError ? "error" as const : planTask.status === "done" ? "success" as const : "idle" as const,
      hasBox,
      feedbackDisabledForSampleBox,
      plannerReady: cliReady,
      taskQueue: loading && planTask.taskId ? {
        queuePosition: planTask.queuePosition,
        etaSeconds: planTask.etaSeconds,
        pollStopped: planTask.pollStopped,
        error: planTask.error,
        resumeDisabled: planTask.resumeDisabled,
        resumeCountdown: planTask.resumeCountdown,
        onResumePoll: planTask.resume,
      } : null,
      animateEmptyScheduleEntrance,
      onPlanEntranceConsumed: () => {
        // 只统计"本次生成"的首次渲染；切班次/重挂载不再重复打点。
        if (planClickAtRef.current !== null) {
          trackTelemetry({
            type: "interaction",
            name: "plan_render",
            page: "calculator",
            durationMs: Math.max(0, Math.round(performance.now() - planClickAtRef.current)),
          });
          planClickAtRef.current = null;
        }
      },
      requiresAccount: !accountCanUseCurrentBox,
      accountControl: CLIENT_SKLAND_ENABLED && activeSklandAccount ? (
        <SklandAccountControl
          account={activeSklandAccount}
          statusSnapshot={sklandStatusSnapshot}
          onOpenSkland={() => navigateToPage("skland")}
        />
      ) : undefined,
      onOpenSetup: handleProtectedSetup,
      upgradeSimulationOpen,
      onOpenUpgradeSimulation: handleProtectedUpgradeSimulation,
      onUpgradeSimulationOpenChange: setUpgradeSimulationOpen,
      onRun: handleProtectedRun,
      onAutoDroneAllocation: handleAutoDroneAllocation,
      onManualDroneAllocation: handleManualDroneAllocation,
      manualDroneSelection: Boolean(manualDroneShifts[activeShift]),
      onSimulateUpgrades: handleSimulateUpgrades,
      upgradeComparison: displayBaseline && displayCanonical ? { trial: displayCanonical } : null,
      scheduleVariant,
      onScheduleVariantChange: setScheduleVariant,
      onUpgradeTrialReady: (trial: PublicPlanData) => {
        if (canonicalResultRef.current?.diagnosticId !== trial.diagnosticId) return;
        setScheduleVariant("trial");
        setActiveShift(0);
      },
      onCancelRun: handleCancelRun,
      onSetActiveShift: setActiveShift,
      onMarkIssue: handleMarkIssue,
      onPerformanceIssue: handlePerformanceIssue,
      onFactoryRecipeChange: handleScheduleFactoryRecipeChange,
      onTradeOrderChange: handleScheduleTradeOrderChange,
      onSwapOperators: handleSwapCalculatorOperators,
      droneTargetRoomId: activeShiftModel?.events?.drone_target_room_id ?? null,
      onDroneTargetChange: handleScheduleDroneTargetChange,
      onEditManualSchedule: handleProtectedEditManualSchedule,
      onDownloadMaa: handleDownloadMaa,
      onDownloadImage: handleDownloadScheduleImage,
      onClearResultNotice: () => setResultClearNotice(null),
      onDismissResultClearWarning: dismissResultClearWarning,
      showProgressionRecalculate: userSettings.showProgressionRecalculate,
      showManualScheduleEdit: userSettings.showManualScheduleEdit,
      scheduleViewControl: userSettings.scheduleViewControl,
      shiftViewControl: userSettings.linkShiftViewControl ? userSettings.scheduleViewControl : userSettings.shiftViewControl,
      imageExportScope: userSettings.imageExportScope,
      showFeedback: userSettings.showFeedback,
      showImages: userSettings.showImages,
      allowReplacementOperatorSort: userSettings.allowReplacementOperatorSort,
      highlightNoLayoutSkill: userSettings.highlightNoLayoutSkill,
    },
    manual: {
      layout,
      operbox: manualPosterBox ?? (accountCanUseCurrentBox ? operbox : null),
      personalOperbox: accountCanUseCurrentBox ? operbox : null,
      authenticated: websiteSessionPending ? undefined : Boolean(websiteSession),
      authPending: websiteSessionPending,
      onRequireWebsiteAccount: () => requestWebsiteAccount("account"),
      sourceName: manualPosterBox ? intl("Common.copiedTraining") : accountCanUseCurrentBox ? fileName : null,
      onPosterWorkingDocumentChange: handlePosterWorkingDocumentChange,
      posterWorkingBox: manualPosterBox,
      posterWorkingLayout: manualPosterLayout,
      onPosterWorkingBoxChange: handlePosterWorkingBoxChange,
      onPosterWorkingLayoutChange: setManualPosterLayoutGuarded,
      posterWorkingDraft: manualPosterDraftSnapshot,
      onPosterWorkingDraftChange: setManualPosterDraftSnapshot,
      posterWorkingShiftDurations: manualPosterShiftDurations,
      onPosterWorkingShiftDurationsChange: setManualPosterShiftDurationsGuarded,
      posterWorkingShiftStartTime: manualPosterShiftStartTime,
      onPosterWorkingShiftStartTimeChange: setManualPosterShiftStartTimeGuarded,
      posterWorkingScheduleMode: manualPosterScheduleMode,
      onPosterWorkingScheduleModeChange: setManualPosterScheduleModeGuarded,
      posterWorkingFiammettaEnabled: manualPosterFiammettaEnabled,
      onPosterWorkingFiammettaEnabledChange: setManualPosterFiammettaEnabledGuarded,
      peekPendingPosterResume,
      consumePendingPosterResume,
      onPosterTargetSwitched: handlePosterTargetSwitched,
      onPosterTargetCleared: handlePosterTargetCleared,
      onPosterDocumentReplacing: handlePosterDocumentReplacing,
      onExitPosterWorkingCopy: handleExitPosterWorkingCopy,
      posterWorkingEpoch: manualPosterSessionEpoch,
      getPosterContextRevision,
      onRegisterPosterEvalInvalidator: registerPosterEvalInvalidator,
      onPosterEfficiencyModeChange: () => invalidatePersonalManualEval(),
      shiftDurations: manualShiftDurations,
      shiftStartTime: manualShiftStartTime,
      scheduleMode: manualScheduleMode,
      fiammettaEnabled: manualFiammettaEnabled,
      initialDraft: accountCanUseCurrentBox ? manualDraftHandoff : null,
      onDraftChange: handleManualDraftChange,
      manualProductChangeRequest,
      onManualProductChangeRequestConsumed: (token: number) => {
        setManualProductChangeRequest((current) => current?.token === token ? null : current);
      },
      restorationReady: hasRestoredSession,
      onInitialDraftConsumed: () => setManualDraftHandoff(null),
      result: manualPlanResult,
      onAgentContextChange: publishManualAgentPageContext,
      evaluationPending: manualEvaluationPending,
      onEvaluate: evaluateManualScheduleFromPage,
      onPaperEvaluate: evaluatePaperManualScheduleFromPage,
      onRestoreEvaluation: restoreManualEvaluation,
      onOpenCalculator: () => navigateToPage("calculator"),
      onShiftDurationsChange: setManualShiftDurations,
      onShiftStartTimeChange: setManualShiftStartTime,
      onScheduleModeChange: setManualScheduleMode,
      onImportedLayoutChange: handleManualImportedLayout,
      showMower: userSettings.showMower,
      onFiammettaEnabledChange: setManualFiammettaEnabled,
      onOpenSetup: handleManualSetup,
      generateMaaPresetQueues: userSettings.generateMaaPresetQueues,
      strictMaaOperatorOrder: userSettings.strictMaaOperatorOrder,
      allowReplacementOperatorSort: userSettings.allowReplacementOperatorSort,
      scheduleViewControl: userSettings.scheduleViewControl,
      shiftViewControl: userSettings.linkShiftViewControl ? userSettings.scheduleViewControl : userSettings.shiftViewControl,
      imageExportScope: userSettings.imageExportScope,
      showImages: userSettings.showImages,
    },
    training: {
      operbox: accountCanUseCurrentBox ? operbox : null,
      layout,
      profile: accountCanUseCurrentBox ? sklandTrainingSync?.data?.profile ?? canonicalResult?.profile : null,
      trainingAdvice: accountCanUseCurrentBox ? (sklandTrainingSync?.data ? sklandTrainingSync.data.trainingAdvice ?? null : canonicalResult?.trainingAdvice ?? null) : null,
      sync: sklandTrainingSync ?? undefined,
      requiresAccount: !accountCanUseCurrentBox,
      onOpenCalculator: () => navigateToPage("calculator"),
      onOpenTrainingPlanner: (targets: TrainingPlannerHandoff) => {
        if (setTrainingPlannerHandoff(targets)) navigateToPage("training-planner");
      },
    },
    trainingPlanner: {
      operbox: accountCanUseCurrentBox ? operbox : null,
      operators: trainingOperators,
      identityKey: inventoryIdentityKey,
    },
    recruitment: {
      operbox: accountCanUseCurrentBox && boxSource !== "sample" ? operbox : null,
      sourceName: accountCanUseCurrentBox && boxSource !== "sample" ? fileName : null,
      pending: websiteSessionPending || !hasRestoredSession,
      onOpenSetup: () => { if (!websiteSession) requestWebsiteAccount("setup"); else handleProtectedSetup(); },
    },
    mastery: {
      operbox: accountCanUseCurrentBox ? operbox : null,
      sourceName: accountCanUseCurrentBox ? fileName : null,
      requiresAccount: !websiteSession && !(boxSource === "sample" && hasBox),
      pending: websiteSessionPending || !hasRestoredSession,
      identityKey: `${websiteUserId ?? "anonymous"}:${sklandActiveAccountId ?? "local"}`,
      onOpenSetup: () => { if (!websiteSession) requestWebsiteAccount("setup"); else handleProtectedSetup(); },
      onRequestAccount: () => requestWebsiteAccount("mastery"),
      pickerRequested: masteryPickerRequested,
      onPickerRequestConsumed: () => setMasteryPickerRequested(false),
    },
    account: {
      authenticated: Boolean(websiteSession),
      pending: websiteSessionPending,
      onSessionChanged: handleWebsiteSessionChanged,
      ...(CLIENT_ACCOUNT_CLOUD_SYNC_ENABLED ? {
        cloudWorkspace: accountCloudWorkspace.cloudWorkspaceData,
        cloudSyncStatus: accountCloudWorkspace.cloudSyncStatus,
        onRestoreSavedPlan: (saved: SavedPlanData) => {
          const context = saved.calculationContext;
          if (!context) return;
          const restoredPreset = resolvePreset(PRESETS.find((item) => item.label === context.presetLabel));
          const restoredLayout = structuredClone(context.layout);
          setPreset(restoredPreset);
          setLayout(restoredLayout);
          setLayoutDirty(JSON.stringify(restoredLayout) !== JSON.stringify(buildBlueprint(restoredPreset)));
          setLayoutSource("local");
          const autoHours = saved.result?.schedule.rotation_mode === "auto_rotation"
            ? saved.result.schedule.auto_metadata?.timing?.shift_hours
            : undefined;
          setRotationKey(resolveRestoredRotationKey(context.rotationProfile, autoHours));
          setFiammettaEnabled(context.fiammettaEnabled);
          workspaceMutationEpochRef.current += 1;
          commitCanonicalResult(saved.result);
          setActiveShift(0);
          if (saved.resultStatus === "legacy_recalculation_required" && !saved.result) {
            setResultClearNotice(intl("App.cloudLegacyResultRecalculationRequired"));
          } else {
            setResultClearNotice(null);
          }
          router.push(workbenchHref("calculator"));
        },
        onCloudDataChanged: accountCloudWorkspace.refreshCloudData,
      } : {}),
    },
    settings: {
      value: userSettings,
      onChange: handleUserSettingsChange,
    },
    skland: CLIENT_SKLAND_ENABLED ? {
      websiteAuthenticated: Boolean(websiteSession),
      websiteSessionPending,
      bindingSummary: sklandBindingSummary,
      onOpenAccount: () => navigateToPage("account"),
      skland: {
        scheduleSnapshot: sklandScheduleSnapshot,
        snapshot: sklandStatusSnapshot,
        accounts: sklandAccounts,
        activeAccountId: sklandActiveAccountId,
        bindingCount: sklandBindingCount,
        sessionLoading: sklandSessionLoading,
        layoutMatches: sklandLayoutMatches ?? false,
        layoutDirty,
        configured: sklandConfigured,
        disabledReason: sklandDisabledReason,
        busy: sklandBusy || posterSklandLeaving,
        error: sklandError,
        onAuthenticated: (session: SklandSessionData) => handleSklandAuthenticated(session, {
          fromPosterSync: Boolean(posterSklandSyncRef.current) || posterSklandSyncActive,
        }),
        onRoleChange: handleSklandRole,
        onLogout: handleSklandLogout,
        onRetryStatus: handleRetrySklandStatus,
        onDeleteAllData: handleDeleteAllSklandData,
        applyLayoutDisabled: posterSklandSyncActive || posterSklandLeaving,
        onApplyLayout: handleApplySklandLayout,
        onContinueSetup: () => {
          if (posterSklandPendingNavigationRef.current) return;
          const posterSync = posterSklandSyncRef.current;
          if (posterSync) {
            posterSklandPendingNavigationRef.current = "setup";
            setPosterSklandLeaving(true);
            reopenPosterSetupOnMountRef.current = true;
            let navResult: unknown;
            try {
              navResult = router.push(posterSync.returnHref);
            } catch {
              if (posterSklandPendingNavigationRef.current === "setup") {
                posterSklandPendingNavigationRef.current = null;
                setPosterSklandLeaving(false);
                reopenPosterSetupOnMountRef.current = false;
              }
              return;
            }
            void Promise.resolve(navResult).catch(() => {
              if (posterSklandPendingNavigationRef.current === "setup") {
                posterSklandPendingNavigationRef.current = null;
                setPosterSklandLeaving(false);
                reopenPosterSetupOnMountRef.current = false;
              }
            });
            return;
          }
          setSetupOpen(true);
        },
        onOpenCalculator: () => {
          if (posterSklandPendingNavigationRef.current) return;
          if (posterSklandSyncRef.current) {
            posterSklandPendingNavigationRef.current = "calculator";
            setPosterSklandLeaving(true);
            reopenPosterSetupOnMountRef.current = false;
            let navResult: unknown;
            try {
              navResult = navigateToPage("calculator");
            } catch {
              if (posterSklandPendingNavigationRef.current === "calculator") {
                posterSklandPendingNavigationRef.current = null;
                setPosterSklandLeaving(false);
              }
              return;
            }
            void Promise.resolve(navResult).catch(() => {
              if (posterSklandPendingNavigationRef.current === "calculator") {
                posterSklandPendingNavigationRef.current = null;
                setPosterSklandLeaving(false);
              }
            });
            return;
          }
          pendingPosterResumeRef.current = null;
          reopenPosterSetupOnMountRef.current = false;
          void navigateToPage("calculator");
        },
        onCopyUid: (uid: string) => {
          void import("./download").then(({ copyText }) => copyText(uid));
        },
      },
    } : null,
    agent: { onPageContextChange: publishAgentPageContext },
  };

  return (
    <AppMotionProvider>
      <TooltipProvider>
    <div
      className="contents"
      data-workbench-hydrated={hasRestoredSession ? "true" : "false"}
      inert={!hasRestoredSession}
      onKeyDown={(event) => {
        if (event.key === "Escape" && websiteAuthDialogOpen) handleWebsiteAuthDialogOpenChange(false);
      }}
    >
    <SidebarProvider data-workbench-shell data-workbench-docked={showWorkbenchDock || undefined} data-agent-docked={showFloatingAgent || undefined} defaultOpen defaultOpenBreakpoint={1280} style={{ "--sidebar-width": "14rem", "--sidebar-width-icon": "3.25rem" } as React.CSSProperties}>
      {trainingSyncLoaded || page === "training" ? (
        <Suspense fallback={null}>
          <SklandTrainingSyncBridge options={sklandTrainingSyncOptions} onChange={setTrainingSyncSnapshot} />
        </Suspense>
      ) : null}
      <AppSidebar page={page} onPageChange={handleAppPageChange} showMower={userSettings.showMower} onSessionChanged={handleWebsiteSessionChanged} onboarding={hasRestoredSession && onboardingPreference !== "dismissed" && !onboardingFinished ? { completed: onboardingCompletedCount, total: ONBOARDING_TASK_COUNT, onOpen: () => setOnboardingOpen(true) } : undefined} />
      <OnboardingChecklist open={onboardingOpen && !onboardingFinished} onOpenChange={setOnboardingOpen}
        statuses={onboardingStatuses}
        visitedPages={onboardingVisits} onNavigate={navigateToPage}
        generating={loading || sampleLoading} generateDisabled={!canRun || loading || sampleLoading || planRetryCountdown > 0} plannerReady={cliReady}
        showSample={!canonicalResult && shouldShowAnonymousSampleTrial({ authenticated: Boolean(websiteSession), hasPersonalBox, onboardingActive: onboardingPreference === "active" })}
        sampleDisabled={sampleLoading || loading || !cliReady || planRetryCountdown > 0}
        onSample={() => { navigateToPage("calculator"); void handleRunSampleTrial(); }}
        onSignIn={() => requestWebsiteAccount("setup")} onImport={handleProtectedSetup}
        onGenerate={() => { navigateToPage("calculator"); handleProtectedRun(); }} onDismiss={dismissOnboarding} />
      <SidebarInset className="isolate">
        <DotDistortionBackground />
        <div data-app-scroll-area={page} data-scroll-restoration-id="workbench-page" data-yeye-scroll={page === "agent" ? undefined : "y"} data-yeye-scroll-slot="workbench-page-scrollbar">
        {page !== "agent" ? <AppTopBar /> : null}
        {agentArtifactNotice && page !== "agent" ? (
          <div className="flex flex-wrap items-center gap-3 border-b bg-[#FFD501]/15 px-4 py-2 text-sm" data-agent-artifact-banner>
            <span className="min-w-0">
              {intl("App.agentArtifactBannerText", { preset: agentArtifactNotice.preset ? `（${agentArtifactNotice.preset}）` : "" })}
            </span>
            <button
              type="button"
              disabled={agentArtifactLoading}
              className="rounded-md bg-[#FFD501] px-3 py-1 text-xs font-medium text-black disabled:opacity-50"
              onClick={() => void applyAgentArtifact(agentArtifactNotice)}
            >
              {agentArtifactLoading ? intl("App.agentArtifactLoading") : intl("App.agentArtifactOpen")}
            </button>
            <button
              type="button"
              className="rounded-md border px-3 py-1 text-xs hover:bg-muted"
              onClick={() => setAgentArtifactNotice(null)}
            >
              {intl("App.agentArtifactIgnore")}
            </button>
          </div>
        ) : null}
        {agentArtifactApplied ? (
          <div className="flex flex-wrap items-center gap-3 border-b bg-emerald-500/10 px-4 py-2 text-sm text-emerald-700 dark:text-emerald-300" data-agent-artifact-applied-banner>
            <span className="min-w-0">
              {intl("App.agentArtifactAppliedText", { preset: agentArtifactApplied.preset ? `（${agentArtifactApplied.preset}）` : "" })}
            </span>
            <button
              type="button"
              className="rounded-md border px-3 py-1 text-xs hover:bg-muted"
              onClick={() => setAgentArtifactApplied(null)}
            >
              {intl("App.agentArtifactIgnore")}
            </button>
          </div>
        ) : null}
        {agentArtifactError ? (
          <div className="flex flex-wrap items-center gap-3 border-b bg-destructive/10 px-4 py-2 text-sm text-destructive" data-agent-artifact-error-banner>
            <span className="min-w-0">{intl("App.agentArtifactErrorText")}</span>
            <button
              type="button"
              className="rounded-md border px-3 py-1 text-xs hover:bg-muted"
              onClick={() => setAgentArtifactError(false)}
            >
              {intl("App.agentArtifactIgnore")}
            </button>
          </div>
        ) : null}
        <LiveActivity
          activity={activity}
          notice={page === "skland" && !sklandSessionLoading && sklandScheduleSnapshot && sklandStatusSnapshot && activeSklandAccount ? sklandRenewalActivity : null}
          trainingSync={page === "training" && accountCanUseCurrentBox ? sklandTrainingSync : null}
          onRetry={() => void handleRetry()}
          retryCountdownSeconds={planRetryCountdown}
          onCopyDiagnostic={() => {
            const error = activity?.error;
            if (!error) return;
            void Promise.all([import("./download"), import("./solver-diagnostic")])
              .then(([{ copyText }, { formatSolverDiagnostic }]) => copyText(formatSolverDiagnostic(error, locale)));
          }}
        />

      <div
        className={page === "agent" ? "app-content-track py-0 md:py-4" : "app-content-track py-4"}
        data-app-content
        inert={!hasRestoredSession}
        aria-busy={!hasRestoredSession}
      >
      <WorkbenchContext.Provider value={workbenchContext}>
        <PrimaryPageTransition pageKey={page}>{children}</PrimaryPageTransition>
      </WorkbenchContext.Provider>
      </div>

      <WorkbenchDock showShortcuts={page === "calculator"}>
      {floatingAgentEnabled ? <Suspense fallback={null}>
        <AgentFloatingWidget
          visible={showFloatingAgent}
          minimized={floatingAgentMinimized}
          onMinimizedChange={setFloatingAgentMinimized}
          automaticContextInput={page === "calculator" ? automaticAgentContextInput : undefined}
          pageContext={page === "manual" ? manualAgentPageContext : page === "account-health" ? accountHealthAgentPageContext : page === "training-planner" ? trainingPlannerAgentPageContext : null}
        />
      </Suspense> : null}
      </WorkbenchDock>

      {page !== "agent" ? <footer className="app-content-track workbench-footer mt-auto flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border/70 py-5 text-xs text-muted-foreground">
        <div className="flex w-full flex-wrap items-center gap-x-4 md:contents">
        <Link preload={false} className="inline-flex min-h-11 items-center underline underline-offset-4 hover:text-foreground" to="/terms">{intl("App.terms")}</Link>
        <Link preload={false} className="inline-flex min-h-11 items-center underline underline-offset-4 hover:text-foreground" to="/privacy">{intl("App.privacy")}</Link>
        <span className="inline-flex items-center gap-x-4">
          <a className="inline-flex min-h-11 items-center underline underline-offset-4 hover:text-foreground" href="/about" data-about-link>{intl("App.about")}</a>
          <Link preload={false} className="inline-flex min-h-11 items-center underline underline-offset-4 hover:text-foreground" to="/wishes" data-wishes-link>{intl("App.wishes")}</Link>
        </span>
        </div>
        <div className="flex w-full min-w-0 flex-col items-start gap-x-3 gap-y-1 md:ml-auto md:w-auto md:flex-row md:flex-wrap md:items-center md:justify-end">
          <FilingLinks />
          <span className="h-4 w-px shrink-0 bg-border max-md:hidden" aria-hidden="true" />
          <a
            href="https://www.rainyun.com/riic_"
            target="_blank"
            rel="noopener noreferrer"
            aria-label={intl("App.sponsoredByRainyunOpensInANewTab")}
            data-rainyun-link
            className="inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-sm px-1 text-[11px] leading-none opacity-70 outline-none transition-[opacity,transform] duration-180 ease-[var(--motion-ease-out)] hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-foreground/40 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:scale-[0.96] motion-reduce:transition-none motion-reduce:active:scale-100"
          >
            <span className="block leading-none" data-rainyun-copy>{intl("App.sponsoredBy")}</span>
            <img
              src="/images/partners/rainyun-logo.png"
              alt=""
              width={1120}
              height={390}
              loading="eager"
              decoding="async"
              className="block h-5 w-14 -translate-y-0.5 object-contain sm:h-[23px] sm:w-16"
            />
            {locale === "en" ? null : <span className="block leading-none">{rawText.text(rawLocale, "cloudComputingProvidedBy")}</span>}
          </a>
        </div>
      </footer> : null}
        </div>

      {CLIENT_ACCOUNT_CLOUD_SYNC_ENABLED ? accountCloudWorkspace.syncElement : null}
      {hasRestoredSession ? <Suspense fallback={null}>
        <ReleaseAnnouncement enabled={page !== "changelog" && !websiteSessionPending && !websiteAuthDialogOpen && !onboardingOpen && !setupOpen && !issueOpen && !pendingProductChange && !pendingManualDraftReplacement && !loading} />
      </Suspense> : null}

      {websiteAuthDialogMounted ? <Suspense fallback={(
        <WebsiteAccountDialogLoading open={websiteAuthDialogOpen} onOpenChange={handleWebsiteAuthDialogOpenChange} />
      )}><WebsiteAccountDialog
          open={websiteAuthDialogOpen}
          onOpenChange={handleWebsiteAuthDialogOpenChange}
          onSessionChanged={handleWebsiteSessionChanged}
          resetToken={websiteAuthResetToken}
        /></Suspense> : null}

      {setupMounted ? <Suspense fallback={(
        <SetupDialogSkeleton open={setupOpen} onOpenChange={handleSetupOpenChange} />
      )}><SetupDialog
        {...(CLIENT_SKLAND_ENABLED ? {
          sklandSnapshot: sklandSnapshotStale ? null : sklandScheduleSnapshot,
          sklandBindingCount,
          sklandConfigured,
          sklandDisabledReason,
          onOpenSkland: openSklandFromSetup,
          onUseSklandSnapshot: isManualPosterSetup ? useSklandSnapshotForManualPoster : useSklandSnapshotFromSetup,
        } : {})}
        open={setupOpen}
        mode={setupMode}
        onOpenChange={handleSetupOpenChange}
        operbox={isManualPosterSetup ? manualPosterBox : operbox}
        boxSource={isManualPosterSetup ? "sample" : boxSource}
        fileName={isManualPosterSetup ? intl("Common.copiedTraining") : fileName}
        inputMode={inputMode}
        onInputModeChange={setInputMode}
        maaPaste={maaPaste}
        onMaaPasteChange={setMaaPaste}
        inputError={inputError}
        resultClearWarningDismissed={resultClearWarningDismissed}
        onMaaFile={isManualPosterSetup ? handleManualPosterBoxFile : handleFile}
        onMaaPaste={isManualPosterSetup ? handleManualPosterMaaPaste : handleMaaPaste}
        workingCopy={isManualPosterSetup}
        onManualBox={isManualPosterSetup ? handleManualPosterBox : handleManualBox}
        onRequireWebsiteAccount={requireWebsiteAccountFromSetup}
        presets={PRESETS}
        preset={isManualPosterSetup && manualPosterLayout ? resolvePreset(PRESETS.find((candidate) => candidate.label === manualPosterLayout.template)) : preset}
        layout={isManualPosterSetup && manualPosterLayout ? manualPosterLayout : layout}
        configurationKey={setupMode === "manual" ? (manualPosterConfigurationKey ?? `${setupConfigurationKey}:${manualScheduleMode}:${manualShiftStartTime}:${manualShiftDurations.join(",")}:${manualFiammettaEnabled}`) : setupConfigurationKey}
        manualDraft={setupMode === "manual" ? (isManualPosterSetup ? manualPosterDraftSnapshot : manualDraftSnapshot) : null}
        onManualProductChange={setupMode === "manual" ? handleManualSetupProductChange : undefined}
        rotationProfile={setupMode === "manual" ? DEFAULT_ROTATION_PROFILE : rotationKey}
        onRotationProfileChange={handleRotationKeyChange}
        customRotation={customRotation}
        onCustomRotationChange={handleCustomRotationChange}
        supportCombinationsEnabled={supportCombinationsEnabled}
        onSupportCombinationsEnabledChange={setSupportCombinationsEnabled}
        manualShiftDurations={isManualPosterSetup ? (manualPosterShiftDurations ?? [...DEFAULT_MANUAL_SHIFT_DURATIONS]) : manualShiftDurations}
        onManualShiftDurationsChange={isManualPosterSetup ? setManualPosterShiftDurationsGuarded : setManualShiftDurations}
        manualShiftStartTime={isManualPosterSetup ? (manualPosterShiftStartTime ?? DEFAULT_MANUAL_SHIFT_START_TIME) : manualShiftStartTime}
        onManualShiftStartTimeChange={isManualPosterSetup ? setManualPosterShiftStartTimeGuarded : setManualShiftStartTime}
        manualScheduleMode={isManualPosterSetup ? (manualPosterScheduleMode ?? "sequential") : manualScheduleMode}
        onManualScheduleModeChange={isManualPosterSetup ? setManualPosterScheduleModeGuarded : setManualScheduleMode}
        fiammettaEnabled={isManualPosterSetup ? effectiveManualPosterFiammettaEnabled : setupMode === "manual" ? effectiveManualFiammettaEnabled : effectiveFiammettaEnabled}
        onFiammettaEnabledChange={isManualPosterSetup ? setManualPosterFiammettaEnabledGuarded : setupMode === "manual" ? setManualFiammettaEnabled : handleFiammettaEnabledChange}
        onPresetSelect={isManualPosterSetup ? (nextPreset) => setManualPosterLayoutGuarded(buildBlueprint(nextPreset)) : handlePresetSelect}
        onLayoutFile={isManualPosterSetup ? handleManualPosterLayoutFile : handleLayoutFile}
        onDownloadLayout={() => {
          const targetLayout = isManualPosterSetup && manualPosterLayout ? manualPosterLayout : layout;
          void import("./download").then(({ downloadJson }) => downloadJson(`layout-${targetLayout.template}.json`, targetLayout));
        }}
        onRestoreResultClearWarning={restoreResultClearWarning}
        storageNotice={storageNotice}
        onClearLocalData={isManualPosterSetup ? () => {} : handleClearLocalData}
        onFactoryRecipeChange={isManualPosterSetup ? (roomId, recipe) => setManualPosterLayoutGuarded((current) => current ? updateFactoryRecipe(current, roomId, recipe) : current) : handleFactoryRecipeChange}
        onTradeOrderChange={isManualPosterSetup ? (roomId, order) => setManualPosterLayoutGuarded((current) => current ? updateTradeOrder(current, roomId, order) : current) : handleTradeOrderChange}
        onRoomLevelChange={isManualPosterSetup ? (roomId, level) => setManualPosterLayoutGuarded((current) => current ? updateRoomLevel(current, roomId, level) : current) : handleRoomLevelChange}
        powerBudget={isManualPosterSetup && manualPosterLayout ? computePowerBudget(manualPosterLayout) : powerBudget}
        onFinish={closeSetup}
        onSkip={closeSetup}
      /></Suspense> : null}

      {issueModalMounted ? <Suspense fallback={null}><IssueNoteModal
        open={issueOpen}
        kind={issueDraftKind}
        row={issueDraftRow}
        note={issueDraftNote}
        saving={feedbackSaving}
        onNoteChange={setIssueDraftNote}
        onSave={handleSaveIssue}
        onCancel={handleCancelIssue}
      /></Suspense> : null}
      {productModalMounted ? <Suspense fallback={null}><ProductChangeConfirmModal
        open={Boolean(pendingProductChange)}
        roomLabel={rows.find((row) => row.roomId === pendingProductChange?.roomId)?.title ?? pendingProductChange?.roomId ?? (intl("App.currentFacility"))}
        changeKind={pendingProductChange?.type === "trade" ? intl("Common.tradeStrategy") : intl("Common.factoryRecipe")}
        nextValueLabel={pendingProductChange ? productChangeLabel(pendingProductChange) ?? (intl("App.newSetting")) : (intl("App.newSetting"))}
        busy={loading && Boolean(pendingProductChange)}
        onConfirm={() => void confirmScheduleProductChange()}
        onCancel={() => setPendingProductChange(null)}
      /></Suspense> : null}
      {pendingManualDraftReplacement ? <Suspense fallback={null}><ManualDraftReplaceDialog
        draft={pendingManualDraftReplacement}
        legacyIncompatible={pendingManualReplaceLegacy}
        onCancel={() => {
          setPendingManualDraftReplacement(null);
          setPendingManualReplaceLegacy(false);
        }}
        onConfirm={confirmManualDraftReplacement}
      /></Suspense> : null}
      </SidebarInset>
      <div id="workbench-page-scrollbar" data-yeye-scroll-slot-host data-app-page-scrollbar aria-hidden="true" />
    </SidebarProvider>
    </div>
      </TooltipProvider>
    </AppMotionProvider>
  );
}

function WorkbenchApp({ children }: { children: ReactNode }) {
  return <WorkbenchAppContent>{children}</WorkbenchAppContent>;
}

export default WorkbenchApp;
