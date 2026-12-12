"use client";

import type { ManualSchedulePageProps } from "@/components/pages/ManualSchedulePage";
import { lazyWithMessages } from "@/i18n/features-client";
import { useLocale as useRawLocale } from "use-intl";
import { createLocalizer as createRawLocalizer, richValue } from "@riic/arknights-domain/i18n/localize";
import type RawMessages from "../../../messages/zh-CN/AK_Raw_components_workbench_ManualScheduleRoute.json";
const rawText = createRawLocalizer<typeof RawMessages>("AK_Raw_components_workbench_ManualScheduleRoute");


import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSearchParams } from "@/navigation";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  beginManualEvaluation,
  canCommitManualEvaluation,
  createManualEvaluationGuard,
  invalidateManualEvaluation,
  syncManualEvaluationContext,
  type ManualPlanResult,
} from "@/manual-plan-result";
import {
  canonicalJsonStringify,
  manualScheduleDraftContentEqual,
  reconcileManualScheduleDraft,
  resizeManualScheduleDraft,
  type ManualScheduleDraft,
  type ManualScheduleMode,
} from "@/manual-schedule";
import type { SchedulePosterDocument } from "@/schedule-poster-document";
import { POSTER_HANDOFF_KEY, POSTER_WORKING_COPY_KEY } from "@/schedule-poster-storage";
import { DEFAULT_MANUAL_SHIFT_START_TIME } from "@/manual-schedule-config";
import { useWorkbench } from "@/workbench-context";
import { normalizeRecycleRoomInLayout } from "@riic/arknights-domain/blueprint";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";

function ManualScheduleLoading() {
  return <section className="grid min-h-[calc(100svh-9rem)] content-start gap-4 py-5" aria-hidden="true" data-manual-schedule-loading><Skeleton className="h-9 w-full" /><Skeleton className="h-20 w-full" /><Skeleton className="h-40 w-full" /></section>;
}
const ManualSchedulePage = lazyWithMessages(() => import("@/components/pages/ManualSchedulePage").then((module) => ({ default: module.ManualSchedulePage })), "apps/arknights/src/components/pages/ManualSchedulePage.tsx");

export function ManualScheduleRoute() {
  const rawLocale = useRawLocale();
  const { manual } = useWorkbench();
  const searchParams = useSearchParams();
  const code = searchParams.get("code");
  const [poster, setPoster] = useState<SchedulePosterDocument | null>(null);
  const [posterBox, setPosterBox] = useState<OperBoxEntry[] | null>(null);
  const posterRef = useRef<SchedulePosterDocument | null>(null);
  const posterBoxRef = useRef<OperBoxEntry[] | null>(null);
  const [posterResultState, setPosterResultState] = useState<{ result: ManualPlanResult; contextKey: string | null } | null>(null);
  const [posterLayout, setPosterLayout] = useState<BaseBlueprint | null>(null);
  const [posterShiftDurations, setPosterShiftDurations] = useState<number[] | null>(null);
  const [posterShiftStartTime, setPosterShiftStartTime] = useState<string | null>(null);
  const [posterScheduleMode, setPosterScheduleMode] = useState<ManualScheduleMode | null>(null);
  const [posterFiammettaEnabled, setPosterFiammettaEnabled] = useState<boolean | null>(null);
  const [posterEfficiencyMode, setPosterEfficiencyMode] = useState<"native" | "manual" | null>(null);
  const [posterEvaluationPending, setPosterEvaluationPending] = useState(false);
  const [revision, setRevision] = useState(0);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const completedTargetRef = useRef<string | null>(null);
  const previousTargetRef = useRef<string | null>(null);
  const activeRestoreIdRef = useRef(0);
  const [initial, setInitial] = useState<ManualScheduleDraft | null>(null);
  const callbacks = useRef(manual);
  const mountedRef = useRef(false);
  const activeImportIdRef = useRef(0);
  const restoreAbortRef = useRef<AbortController | null>(null);
  const posterEvalGuardRef = useRef(createManualEvaluationGuard());
  const lastClearedContextRevisionRef = useRef(0);
  const posterLastDraftRef = useRef<ManualScheduleDraft | null>(null);
  const prevPosterRef = useRef<SchedulePosterDocument | null>(null);
  const { getPosterContextRevision, onRegisterPosterEvalInvalidator } = manual;
  const invalidatePosterEval = useCallback(() => {
    invalidateManualEvaluation(posterEvalGuardRef.current, { bumpContextRevision: true });
    lastClearedContextRevisionRef.current = posterEvalGuardRef.current.contextRevision;
    setPosterEvaluationPending(false);
  }, []);
  useLayoutEffect(() => {
    callbacks.current = manual;
    posterRef.current = poster;
    posterBoxRef.current = manual.posterWorkingBox ?? posterBox;
    posterEvalGuardRef.current.getExternalRevision = getPosterContextRevision;
  }, [getPosterContextRevision, manual, poster, posterBox]);
  useEffect(() => {
    return onRegisterPosterEvalInvalidator?.(() => {
      invalidatePosterEval();
    });
  }, [invalidatePosterEval, onRegisterPosterEvalInvalidator]);
  const clearPosterWorkingCopy = useCallback(() => {
    const shared = callbacks.current;
    shared.onPosterWorkingDocumentChange?.(null);
    shared.onPosterWorkingBoxChange?.(null);
    shared.onPosterWorkingLayoutChange?.(null);
    shared.onPosterWorkingDraftChange?.(null);
    shared.onPosterWorkingShiftDurationsChange?.(null);
    shared.onPosterWorkingShiftStartTimeChange?.(null);
    shared.onPosterWorkingScheduleModeChange?.(null);
    shared.onPosterWorkingFiammettaEnabledChange?.(null);
  }, []);
  useEffect(() => {
    mountedRef.current = true;
    if (posterRef.current && posterBoxRef.current) {
      const shared = callbacks.current;
      shared.onPosterWorkingDocumentChange?.(posterRef.current);
      shared.onPosterWorkingBoxChange?.(posterBoxRef.current);
    }
    return () => {
      mountedRef.current = false;
      activeRestoreIdRef.current += 1;
      activeImportIdRef.current += 1;
      restoreAbortRef.current?.abort();
      restoreAbortRef.current = null;
      clearPosterWorkingCopy();
    };
  }, [clearPosterWorkingCopy]);
  async function importPoster(document: SchedulePosterDocument, signal?: AbortSignal) {
    const importId = ++activeImportIdRef.current;
    const [{ posterDraftForManual }, { defaultPosterOperator, posterOperators }] = await Promise.all([
      import("@/schedule-poster-document"),
      import("@/schedule-poster-operators"),
    ]);
    if (signal?.aborted || !mountedRef.current || activeImportIdRef.current !== importId) return;
    const operators = posterOperators(document);
    const seenOperatorNames = new Set(operators.map((entry) => entry.name));
    const docOperatorByName = new Map(document.operators.map((entry) => [entry.name, entry]));
    const fiammettaTargets = document.draft.shifts
      .map((shift) => shift.fiammettaTarget)
      .filter((name): name is string => Boolean(name));
    for (const target of fiammettaTargets) {
      if (seenOperatorNames.has(target)) continue;
      const docEntry = docOperatorByName.get(target);
      const resolved = docEntry && docEntry.own
        ? structuredClone(docEntry)
        : defaultPosterOperator(target);
      if (resolved) {
        operators.push({ ...resolved, own: true });
        seenOperatorNames.add(target);
      }
    }
    const nextDocumentOperators = [...operators];
    for (const target of fiammettaTargets) {
      if (seenOperatorNames.has(target)) continue;
      const docEntry = docOperatorByName.get(target);
      if (docEntry) {
        nextDocumentOperators.push(structuredClone(docEntry));
        seenOperatorNames.add(target);
      }
    }
    const clonedLayout = structuredClone(document.layout);
    const baseInitial = posterDraftForManual(document);
    const nextInitial: ManualScheduleDraft = {
      ...baseInitial,
      externalOperatorNames: [...new Set([
        ...baseInitial.externalOperatorNames,
        ...fiammettaTargets,
      ])],
    };
    const durations = document.draft.shifts.map(shift => shift.durationHours);
    const startTime = document.draft.startTime || DEFAULT_MANUAL_SHIFT_START_TIME;
    invalidateManualEvaluation(posterEvalGuardRef.current, { bumpContextRevision: true, resetContextKey: true });
    lastClearedContextRevisionRef.current = posterEvalGuardRef.current.contextRevision;
    posterLastDraftRef.current = null;
    setPosterEvaluationPending(false);
    setInitial(nextInitial);
    setPosterResultState(null);
    setPosterLayout(clonedLayout);
    setPosterShiftDurations(durations);
    setPosterShiftStartTime(startTime);
    setPosterScheduleMode(document.draft.scheduleMode);
    setPosterFiammettaEnabled(document.draft.fiammettaEnabled);
    setPosterEfficiencyMode(document.efficiencyMode);
    const nextDocument = { ...document, operators: nextDocumentOperators };
    setPosterBox(operators);
    setPoster(nextDocument);
    setRevision(value => value + 1);
    const shared = callbacks.current;
    shared.onPosterWorkingDocumentChange?.(nextDocument);
    shared.onPosterWorkingBoxChange?.(operators);
    shared.onPosterWorkingLayoutChange?.(clonedLayout);
    shared.onPosterWorkingDraftChange?.(nextInitial);
    shared.onPosterWorkingShiftDurationsChange?.(durations);
    shared.onPosterWorkingShiftStartTimeChange?.(startTime);
    shared.onPosterWorkingScheduleModeChange?.(document.draft.scheduleMode);
    shared.onPosterWorkingFiammettaEnabledChange?.(document.draft.fiammettaEnabled);
  }
  const applyResumedPoster = useCallback((resumed: NonNullable<ReturnType<NonNullable<ManualSchedulePageProps["consumePendingPosterResume"]>>>) => {
    const operators = structuredClone(resumed.box);
    const clonedLayout = structuredClone(resumed.layout);
    const resizedDraft = resizeManualScheduleDraft(
      structuredClone(resumed.draft),
      resumed.shiftDurations,
      resumed.draft.startTime === "" && resumed.shiftStartTime === DEFAULT_MANUAL_SHIFT_START_TIME
        ? ""
        : resumed.shiftStartTime,
    );
    const ownedNames = new Set(operators.filter((entry) => entry.own).map((entry) => entry.name));
    const draftReferencedNames = new Set<string>(
      resizedDraft.shifts.flatMap((shift) => [
        ...Object.values(shift.rooms).flatMap((room) => room.operators),
        shift.fiammettaTarget,
      ]).filter((name): name is string => Boolean(name)),
    );
    resizedDraft.externalOperatorNames = [...new Set([
      ...resizedDraft.externalOperatorNames,
      ...[...draftReferencedNames].filter((name) => !ownedNames.has(name)),
    ])];
    const nextInitial: ManualScheduleDraft = {
      ...reconcileManualScheduleDraft(resizedDraft, clonedLayout, operators),
      scheduleMode: resumed.scheduleMode,
      fiammettaEnabled: resumed.fiammettaEnabled,
    };
    const nextDocumentOperatorByName = new Map(operators.map((entry) => [entry.name, structuredClone(entry)]));
    const resumedOperatorByName = new Map(resumed.document.operators.map((entry) => [entry.name, entry]));
    const extraDocumentNames = [
      ...draftReferencedNames,
      ...resumed.document.presentation.dormHangerOperators.filter((name): name is string => Boolean(name)),
      ...(resumed.fiammettaEnabled ? ["菲亚梅塔"] : []),
    ];
    for (const name of extraDocumentNames) {
      if (nextDocumentOperatorByName.get(name)?.own) continue;
      const existing = resumedOperatorByName.get(name);
      if (existing?.own) {
        nextDocumentOperatorByName.set(name, structuredClone(existing));
      }
    }
    const nextDocumentOperators = [...nextDocumentOperatorByName.values()];
    const durations = [...resumed.shiftDurations];
    const startTime = resumed.shiftStartTime || DEFAULT_MANUAL_SHIFT_START_TIME;
    const nextDocument: SchedulePosterDocument = {
      ...structuredClone(resumed.document),
      layout: clonedLayout,
      draft: nextInitial,
      operators: nextDocumentOperators,
    };
    invalidateManualEvaluation(posterEvalGuardRef.current, { bumpContextRevision: true, resetContextKey: true });
    lastClearedContextRevisionRef.current = posterEvalGuardRef.current.contextRevision;
    posterLastDraftRef.current = null;
    setPosterEvaluationPending(false);
    setInitial(nextInitial);
    setPosterResultState(null);
    setPosterLayout(clonedLayout);
    setPosterShiftDurations(durations);
    setPosterShiftStartTime(startTime);
    setPosterScheduleMode(resumed.scheduleMode);
    setPosterFiammettaEnabled(resumed.fiammettaEnabled);
    setPosterEfficiencyMode(nextDocument.efficiencyMode);
    setPosterBox(operators);
    setPoster(nextDocument);
    setRevision(value => value + 1);
    const shared = callbacks.current;
    shared.onPosterWorkingDocumentChange?.(nextDocument);
    shared.onPosterWorkingBoxChange?.(operators);
    shared.onPosterWorkingLayoutChange?.(clonedLayout);
    shared.onPosterWorkingDraftChange?.(nextInitial);
    shared.onPosterWorkingShiftDurationsChange?.(durations);
    shared.onPosterWorkingShiftStartTimeChange?.(startTime);
    shared.onPosterWorkingScheduleModeChange?.(resumed.scheduleMode);
    shared.onPosterWorkingFiammettaEnabledChange?.(resumed.fiammettaEnabled);
  }, []);
  useEffect(() => {
    if (!manual.restorationReady) return;
    const targetKey = code ? `code:${code}` : "local";
    if (completedTargetRef.current === targetKey) return;

    if (previousTargetRef.current !== null && previousTargetRef.current !== targetKey) {
      activeImportIdRef.current += 1;
      restoreAbortRef.current?.abort();
      restoreAbortRef.current = null;
      completedTargetRef.current = null;
      invalidateManualEvaluation(posterEvalGuardRef.current, { bumpContextRevision: true, resetContextKey: true });
      lastClearedContextRevisionRef.current = posterEvalGuardRef.current.contextRevision;
      posterLastDraftRef.current = null;
      prevPosterRef.current = null;
      setPosterEvaluationPending(false);
      setPoster(null);
      setPosterBox(null);
      setPosterResultState(null);
      setPosterLayout(null);
      setPosterShiftDurations(null);
      setPosterShiftStartTime(null);
      setPosterScheduleMode(null);
      setPosterFiammettaEnabled(null);
      setPosterEfficiencyMode(null);
      setInitial(null);
      setError("");
      setReady(false);
      setRevision(value => value + 1);
      clearPosterWorkingCopy();
      try { window.sessionStorage.removeItem(POSTER_WORKING_COPY_KEY); } catch { /* ignore */ }
      callbacks.current.onPosterTargetSwitched?.(targetKey);
    }
    previousTargetRef.current = targetKey;

    const restoreId = ++activeRestoreIdRef.current;
    const controller = new AbortController();
    restoreAbortRef.current = controller;
    async function restore() {
      try {
        if (callbacks.current.peekPendingPosterResume?.(targetKey)) {
          await Promise.resolve();
          if (controller.signal.aborted || !mountedRef.current || activeRestoreIdRef.current !== restoreId) return;
          const resumed = callbacks.current.consumePendingPosterResume?.(targetKey) ?? null;
          if (resumed) {
            applyResumedPoster(resumed);
            completedTargetRef.current = targetKey;
            return;
          }
        }
        const handoffKey = `${POSTER_HANDOFF_KEY}.manual`;
        const handoff = code ? null : window.sessionStorage.getItem(handoffKey);
        let cached: string | null = null;
        try { cached = window.sessionStorage.getItem(POSTER_WORKING_COPY_KEY); } catch { /* ignore */ }
        if (!code && !handoff && !cached) {
          callbacks.current.consumePendingPosterResume?.(targetKey);
          callbacks.current.onPosterTargetCleared?.();
          if (!controller.signal.aborted && mountedRef.current && activeRestoreIdRef.current === restoreId) {
            completedTargetRef.current = targetKey;
            setReady(true);
          }
          return;
        }
        callbacks.current.consumePendingPosterResume?.(targetKey);
        const { readPosterFile } = await import("@/schedule-poster-document");
        if (controller.signal.aborted || !mountedRef.current || activeRestoreIdRef.current !== restoreId) return;
        let workingCopy: SchedulePosterDocument | null = null;
        if (cached) {
          try {
            const saved = JSON.parse(cached) as { code?: string | null; document?: unknown };
            if ((saved?.code ?? null) === (code ?? null)) {
              workingCopy = readPosterFile(JSON.stringify(saved.document));
            }
          } catch { /* A broken local copy must not prevent importing a valid code or file. */ }
        }
        if (code) {
          if (!/^[a-f0-9]{12}$/.test(code)) throw new Error("@manual:invalidCode");
          if (workingCopy) {
            await importPoster(workingCopy, controller.signal);
          } else {
            const response = await fetch(`/api/schedule-posters?code=${code}`, { signal: controller.signal });
            if (controller.signal.aborted || !mountedRef.current || activeRestoreIdRef.current !== restoreId) return;
            const payload = await response.json();
            if (controller.signal.aborted || !mountedRef.current || activeRestoreIdRef.current !== restoreId) return;
            if (!response.ok) throw new Error(payload.error);
            await importPoster(readPosterFile(JSON.stringify(payload.document)), controller.signal);
          }
          if (!controller.signal.aborted && mountedRef.current && activeRestoreIdRef.current === restoreId) {
            completedTargetRef.current = targetKey;
          }
        } else if (handoff) {
          await importPoster(readPosterFile(handoff), controller.signal);
          if (!controller.signal.aborted && mountedRef.current && activeRestoreIdRef.current === restoreId) {
            completedTargetRef.current = targetKey;
            window.sessionStorage.removeItem(handoffKey);
          }
        } else if (workingCopy) {
          await importPoster(workingCopy, controller.signal);
          if (!controller.signal.aborted && mountedRef.current && activeRestoreIdRef.current === restoreId) {
            completedTargetRef.current = targetKey;
          }
        } else {
          callbacks.current.onPosterTargetCleared?.();
          if (!controller.signal.aborted && mountedRef.current && activeRestoreIdRef.current === restoreId) {
            completedTargetRef.current = targetKey;
            setReady(true);
          }
        }
      } catch (e) {
        if (controller.signal.aborted || !mountedRef.current || activeRestoreIdRef.current !== restoreId) return;
        callbacks.current.onPosterTargetCleared?.();
        completedTargetRef.current = targetKey;
        setError(e instanceof Error ? e.message : "@manual:loadFailed");
      } finally {
        if (restoreAbortRef.current === controller) restoreAbortRef.current = null;
        if (!controller.signal.aborted && mountedRef.current && activeRestoreIdRef.current === restoreId) {
          setReady(true);
        }
      }
    }
    void restore();
    return () => {
      controller.abort();
      activeImportIdRef.current += 1;
      if (restoreAbortRef.current === controller) restoreAbortRef.current = null;
    };
  }, [applyResumedPoster, clearPosterWorkingCopy, code, manual.restorationReady]);
  const activePosterBox = poster
    ? (manual.posterWorkingBox ?? posterBox ?? manual.operbox)
    : manual.operbox;
  const activePosterLayout = poster
    ? (manual.posterWorkingLayout ?? posterLayout ?? poster.layout)
    : manual.layout;
  const activePosterShiftDurations = poster
    ? (manual.posterWorkingShiftDurations ?? posterShiftDurations ?? poster.draft.shifts.map(shift => shift.durationHours))
    : manual.shiftDurations;
  const activePosterShiftStartTime = poster
    ? (manual.posterWorkingShiftStartTime ?? posterShiftStartTime ?? (poster.draft.startTime || DEFAULT_MANUAL_SHIFT_START_TIME))
    : manual.shiftStartTime;
  const activePosterScheduleMode = poster
    ? (manual.posterWorkingScheduleMode ?? posterScheduleMode ?? poster.draft.scheduleMode)
    : manual.scheduleMode;
  const activePosterFiammettaEnabled = poster
    ? (manual.posterWorkingFiammettaEnabled ?? posterFiammettaEnabled ?? poster.draft.fiammettaEnabled)
    : manual.fiammettaEnabled;
  const activePosterEfficiencyMode = poster
    ? (posterEfficiencyMode ?? poster.efficiencyMode)
    : "native";
  const buildPosterEvalContextKey = (efficiencyMode: "native" | "manual") => canonicalJsonStringify([
    activePosterLayout,
    activePosterBox,
    manual.operbox,
    activePosterShiftDurations,
    activePosterShiftStartTime,
    activePosterScheduleMode,
    activePosterFiammettaEnabled,
    efficiencyMode,
  ]);
  const posterEvalContextKey = poster
    ? buildPosterEvalContextKey(activePosterEfficiencyMode)
    : null;
  const posterResult = posterResultState && posterResultState.contextKey === posterEvalContextKey
    ? posterResultState.result
    : null;
  useLayoutEffect(() => {
    if (!poster) {
      prevPosterRef.current = null;
      posterEvalGuardRef.current.contextKey = undefined;
      return;
    }
    if (prevPosterRef.current !== poster) {
      prevPosterRef.current = poster;
      posterEvalGuardRef.current.contextKey = posterEvalContextKey;
      lastClearedContextRevisionRef.current = posterEvalGuardRef.current.contextRevision;
      return;
    }
    if (
      syncManualEvaluationContext(posterEvalGuardRef.current, posterEvalContextKey)
      || posterEvalGuardRef.current.contextRevision !== lastClearedContextRevisionRef.current
    ) {
      lastClearedContextRevisionRef.current = posterEvalGuardRef.current.contextRevision;
      setPosterEvaluationPending(false);
      setPosterResultState((current) => (current && current.contextKey !== posterEvalContextKey ? null : current));
    }
  }, [poster, posterEvalContextKey]);
  async function inheritPersonalBox() {
    if (!poster || !manual.personalOperbox?.length) return;
    const personalOperbox = manual.personalOperbox;
    const currentDraft = manual.posterWorkingDraft ?? posterLastDraftRef.current ?? poster.draft;
    const sourceDoc: SchedulePosterDocument = {
      ...poster,
      layout: activePosterLayout,
      draft: structuredClone(currentDraft),
      efficiencyMode: activePosterEfficiencyMode,
    };
    const [{ posterDraftForPersonalBox }, { mergePosterOperatorsWithPersonalBox }] = await Promise.all([
      import("@/schedule-poster-document"),
      import("@/schedule-poster-operators"),
    ]);
    const nextOperators = mergePosterOperatorsWithPersonalBox(sourceDoc, personalOperbox);
    const nextDraft = posterDraftForPersonalBox(sourceDoc, personalOperbox, activePosterLayout);
    const nextDocument: SchedulePosterDocument = {
      ...sourceDoc,
      operators: nextOperators,
      draft: nextDraft,
    };
    invalidatePosterEval();
    posterLastDraftRef.current = null;
    setInitial(nextDraft);
    setPosterResultState(null);
    setPosterBox(nextOperators);
    setPoster(nextDocument);
    setRevision((value) => value + 1);
    const shared = callbacks.current;
    shared.onPosterWorkingDocumentChange?.(nextDocument);
    shared.onPosterWorkingBoxChange?.(nextOperators);
    shared.onPosterWorkingDraftChange?.(nextDraft);
  }
  if (!ready) return <ManualScheduleLoading />;
  return <>
    {error ? <p role="alert" className="mb-3 text-sm text-destructive">{error === "@manual:invalidCode" ? rawText.text(rawLocale, "invalidCode") : error === "@manual:loadFailed" ? rawText.text(rawLocale, "loadFailed") : error}</p> : null}
    {poster ? <div className="mb-3 flex flex-wrap items-center gap-3 border-y py-2 text-xs text-muted-foreground"><span>{rawText.rich(rawLocale, "scheduleCopyUsesTheScheduleSTrainingLevelsWhich", { part1: richValue((poster.meta.title)) })}</span>{manual.personalOperbox?.length ? <Button size="sm" variant="outline" data-poster-inherit-personal-box onClick={() => void inheritPersonalBox()}>{rawText.text(rawLocale, "inheritPersonalBox")}</Button> : null}<Button size="sm" variant="ghost" onClick={() => {
      manual.onExitPosterWorkingCopy?.();
      try { window.sessionStorage.removeItem(POSTER_WORKING_COPY_KEY); } catch { /* ignore */ }
      clearPosterWorkingCopy();
      window.location.href = "/manual";
    }}>{rawText.text(rawLocale, "backToPersonalDraft")}</Button></div> : null}
    <Suspense fallback={<ManualScheduleLoading />}>
    <ManualSchedulePage
      key={revision}
      {...manual}
      {...(poster
        ? {
            persistDraft: false,
            sourceName: rawText.text(rawLocale, "copiedTraining"),
            operbox: activePosterBox,
            layout: activePosterLayout,
            shiftDurations: activePosterShiftDurations,
            shiftStartTime: activePosterShiftStartTime,
            scheduleMode: activePosterScheduleMode,
            fiammettaEnabled: activePosterFiammettaEnabled,
            onInheritPersonalBox: manual.personalOperbox?.length ? inheritPersonalBox : undefined,
            onImportedLayoutChange: (nextLayout) => {
              const cloned = normalizeRecycleRoomInLayout(structuredClone(nextLayout));
              invalidatePosterEval();
              setPosterLayout(cloned);
              manual.onPosterWorkingLayoutChange?.(cloned);
            },
            onShiftDurationsChange: (durations) => {
              invalidatePosterEval();
              setPosterShiftDurations(durations);
              manual.onPosterWorkingShiftDurationsChange?.(durations);
            },
            onShiftStartTimeChange: (startTime) => {
              invalidatePosterEval();
              setPosterShiftStartTime(startTime);
              manual.onPosterWorkingShiftStartTimeChange?.(startTime);
            },
            onScheduleModeChange: (mode) => {
              invalidatePosterEval();
              setPosterScheduleMode(mode);
              manual.onPosterWorkingScheduleModeChange?.(mode);
            },
            onFiammettaEnabledChange: (enabled) => {
              invalidatePosterEval();
              setPosterFiammettaEnabled(enabled);
              manual.onPosterWorkingFiammettaEnabledChange?.(enabled);
            },
            onPosterEfficiencyModeChange: (nextMode) => {
              invalidatePosterEval();
              setPosterEfficiencyMode(nextMode);
            },
            onDraftChange: (nextDraft) => {
              if (posterLastDraftRef.current !== null && !manualScheduleDraftContentEqual(posterLastDraftRef.current, nextDraft)) {
                invalidatePosterEval();
              }
              posterLastDraftRef.current = nextDraft;
              manual.onPosterWorkingDraftChange?.(nextDraft);
            },
            initialDraft: initial,
            restorationReady: true,
            onInitialDraftConsumed: () => setInitial(null),
            personalOperbox: manual.personalOperbox,
            result: posterResult,
            evaluationPending: posterEvaluationPending,
            onRestoreEvaluation: () => {},
            onEvaluate: async (input) => {
              const targetContextKey = buildPosterEvalContextKey("native");
              if (activePosterEfficiencyMode !== "native") {
                setPosterEfficiencyMode("native");
              }
              posterEvalGuardRef.current.contextKey = targetContextKey;
              const token = beginManualEvaluation(posterEvalGuardRef.current);
              setPosterEvaluationPending(true);
              try {
                const res = await manual.onEvaluate({
                  ...input,
                  layout: input.layout ?? activePosterLayout,
                  persistCache: false,
                });
                if (res && canCommitManualEvaluation(posterEvalGuardRef.current, token)) {
                  setPosterResultState({ result: res, contextKey: token.contextKey ?? targetContextKey });
                  return res;
                }
                return undefined;
              } catch (error) {
                if (!canCommitManualEvaluation(posterEvalGuardRef.current, token)) {
                  return undefined;
                }
                throw error;
              } finally {
                if (
                  posterEvalGuardRef.current.latestSeq === token.seq
                  && posterEvalGuardRef.current.version === token.version
                  && posterEvalGuardRef.current.contextRevision === token.contextRevision
                  && (token.externalRevision === undefined || posterEvalGuardRef.current.getExternalRevision?.() === token.externalRevision)
                ) {
                  setPosterEvaluationPending(false);
                }
              }
            },
            onPaperEvaluate: async (input) => {
              const targetContextKey = buildPosterEvalContextKey("manual");
              if (activePosterEfficiencyMode !== "manual") {
                setPosterEfficiencyMode("manual");
              }
              posterEvalGuardRef.current.contextKey = targetContextKey;
              const token = beginManualEvaluation(posterEvalGuardRef.current);
              setPosterEvaluationPending(true);
              try {
                const res = await manual.onPaperEvaluate({
                  ...input,
                  layout: input.layout ?? activePosterLayout,
                  persistCache: false,
                });
                if (res && canCommitManualEvaluation(posterEvalGuardRef.current, token)) {
                  setPosterResultState({ result: res, contextKey: token.contextKey ?? targetContextKey });
                  return res;
                }
                return undefined;
              } catch (error) {
                if (!canCommitManualEvaluation(posterEvalGuardRef.current, token)) {
                  return undefined;
                }
                throw error;
              } finally {
                if (
                  posterEvalGuardRef.current.latestSeq === token.seq
                  && posterEvalGuardRef.current.version === token.version
                  && posterEvalGuardRef.current.contextRevision === token.contextRevision
                  && (token.externalRevision === undefined || posterEvalGuardRef.current.getExternalRevision?.() === token.externalRevision)
                ) {
                  setPosterEvaluationPending(false);
                }
              }
            },
          }
        : {})}
      initialPosterDocument={poster}
      onImportPoster={document => {
        activeRestoreIdRef.current += 1;
        restoreAbortRef.current?.abort();
        restoreAbortRef.current = null;
        callbacks.current.onPosterDocumentReplacing?.();
        void importPoster(document).catch(error => { if (mountedRef.current) setError(error instanceof Error ? error.message : rawText.text(rawLocale, "loadFailed")); });
      }}
    />
    </Suspense>
  </>;
}
