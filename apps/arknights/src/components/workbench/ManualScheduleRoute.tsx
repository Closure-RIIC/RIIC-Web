"use client";

import { lazyWithMessages } from "@/i18n/features-client";
import { useLocale as useRawLocale } from "use-intl";
import { createLocalizer as createRawLocalizer, richValue } from "@riic/arknights-domain/i18n/localize";
import type RawMessages from "../../../messages/zh-CN/AK_Raw_components_workbench_ManualScheduleRoute.json";
const rawText = createRawLocalizer<typeof RawMessages>("AK_Raw_components_workbench_ManualScheduleRoute");


import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  beginManualEvaluation,
  canCommitManualEvaluation,
  createManualEvaluationGuard,
  invalidateManualEvaluation,
  type ManualPlanResult,
} from "@/manual-plan-result";
import {
  manualScheduleDraftContentEqual,
  type ManualScheduleDraft,
  type ManualScheduleMode,
} from "@/manual-schedule";
import type { SchedulePosterDocument } from "@/schedule-poster-document";
import { POSTER_HANDOFF_KEY } from "@/schedule-poster-storage";
import { DEFAULT_MANUAL_SHIFT_START_TIME } from "@/manual-schedule-config";
import { useWorkbench } from "@/workbench-context";
import type { BaseBlueprint } from "@riic/arknights-domain/types";

function ManualScheduleLoading() {
  return <section className="grid min-h-[calc(100svh-9rem)] content-start gap-4 py-5" aria-hidden="true" data-manual-schedule-loading><Skeleton className="h-9 w-full" /><Skeleton className="h-20 w-full" /><Skeleton className="h-40 w-full" /></section>;
}
const ManualSchedulePage = lazyWithMessages(() => import("@/components/pages/ManualSchedulePage").then((module) => ({ default: module.ManualSchedulePage })), "apps/arknights/src/components/pages/ManualSchedulePage.tsx");

export function ManualScheduleRoute() {
  const rawLocale = useRawLocale();
  const { manual } = useWorkbench();
  const [poster, setPoster] = useState<SchedulePosterDocument | null>(null);
  const [posterResult, setPosterResult] = useState<ManualPlanResult | null>(null);
  const [posterLayout, setPosterLayout] = useState<BaseBlueprint | null>(null);
  const [posterShiftDurations, setPosterShiftDurations] = useState<number[] | null>(null);
  const [posterShiftStartTime, setPosterShiftStartTime] = useState<string | null>(null);
  const [posterScheduleMode, setPosterScheduleMode] = useState<ManualScheduleMode | null>(null);
  const [posterFiammettaEnabled, setPosterFiammettaEnabled] = useState<boolean | null>(null);
  const [posterEvaluationPending, setPosterEvaluationPending] = useState(false);
  const [revision, setRevision] = useState(0);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const restored = useRef(false);
  const [initial, setInitial] = useState<ManualScheduleDraft | null>(null);
  const callbacks = useRef(manual);
  const posterEvalGuardRef = useRef(createManualEvaluationGuard());
  const posterLastDraftRef = useRef<ManualScheduleDraft | null>(null);
  useEffect(() => { callbacks.current = manual; }, [manual]);
  useEffect(() => () => {
    callbacks.current.onPosterWorkingBoxChange?.(null);
    callbacks.current.onPosterWorkingLayoutChange?.(null);
  }, []);
  async function importPoster(document: SchedulePosterDocument) {
    const [{ posterDraftForManual }, { posterOperators }] = await Promise.all([
      import("@/schedule-poster-document"),
      import("@/schedule-poster-operators"),
    ]);
    const operators = posterOperators(document);
    const clonedLayout = structuredClone(document.layout);
    invalidateManualEvaluation(posterEvalGuardRef.current, { bumpContextRevision: true });
    posterLastDraftRef.current = null;
    setPosterEvaluationPending(false);
    setInitial(posterDraftForManual(document));
    setPosterResult(null);
    setPosterLayout(clonedLayout);
    setPosterShiftDurations(document.draft.shifts.map(shift => shift.durationHours));
    setPosterShiftStartTime(document.draft.startTime || DEFAULT_MANUAL_SHIFT_START_TIME);
    setPosterScheduleMode(document.draft.scheduleMode);
    setPosterFiammettaEnabled(document.draft.fiammettaEnabled);
    setPoster({ ...document, operators });
    setRevision(value => value + 1);
    const shared = callbacks.current;
    shared.onPosterWorkingBoxChange?.(operators);
    shared.onPosterWorkingLayoutChange?.(clonedLayout);
  }
  useEffect(() => {
    if (restored.current || !manual.restorationReady) return;
    restored.current = true;
    async function restore() {
      try {
        const code = new URLSearchParams(window.location.search).get("code");
        const handoffKey = `${POSTER_HANDOFF_KEY}.manual`;
        const handoff = code ? null : window.sessionStorage.getItem(handoffKey);
        if (!code && !handoff) { setReady(true); return; }
        const { readPosterFile } = await import("@/schedule-poster-document");
        if (code) {
          if (!/^[a-f0-9]{12}$/.test(code)) throw new Error("@manual:invalidCode");
          const response = await fetch(`/api/schedule-posters?code=${code}`);
          const payload = await response.json(); if (!response.ok) throw new Error(payload.error);
          await importPoster(readPosterFile(JSON.stringify(payload.document)));
        } else {
          if (handoff) { await importPoster(readPosterFile(handoff)); window.sessionStorage.removeItem(handoffKey); }
        }
      } catch (e) { setError(e instanceof Error ? e.message : "@manual:loadFailed"); }
      finally { setReady(true); }
    }
    void restore();
  }, [manual.restorationReady]);
  if (!ready) return <ManualScheduleLoading />;
  const activePosterLayout = poster
    ? (manual.posterWorkingLayout ?? posterLayout ?? poster.layout)
    : manual.layout;
  return <>
    {error ? <p role="alert" className="mb-3 text-sm text-destructive">{error === "@manual:invalidCode" ? rawText.text(rawLocale, "invalidCode") : error === "@manual:loadFailed" ? rawText.text(rawLocale, "loadFailed") : error}</p> : null}
    {poster ? <div className="mb-3 flex flex-wrap items-center gap-3 border-y py-2 text-xs text-muted-foreground"><span>{rawText.rich(rawLocale, "scheduleCopyUsesTheScheduleSTrainingLevelsWhich", { part1: richValue((poster.meta.title)) })}</span><Button size="sm" variant="ghost" onClick={() => {
      callbacks.current.onPosterWorkingBoxChange?.(null);
      callbacks.current.onPosterWorkingLayoutChange?.(null);
      window.location.href = "/manual";
    }}>{rawText.text(rawLocale, "backToPersonalDraft")}</Button></div> : null}
    {/* R4.2 integration hook: wt-web-integrate wires personalOperbox inheritance action onto poster/copied schedules here. */}
    <ManualSchedulePage
      key={revision}
      {...manual}
      {...(poster
        ? {
            persistDraft: false,
            sourceName: rawText.text(rawLocale, "copiedTraining"),
            layout: activePosterLayout,
            shiftDurations: posterShiftDurations ?? poster.draft.shifts.map(shift => shift.durationHours),
            shiftStartTime: posterShiftStartTime ?? (poster.draft.startTime || DEFAULT_MANUAL_SHIFT_START_TIME),
            scheduleMode: posterScheduleMode ?? poster.draft.scheduleMode,
            fiammettaEnabled: posterFiammettaEnabled ?? poster.draft.fiammettaEnabled,
            onImportedLayoutChange: (nextLayout) => {
              const cloned = structuredClone(nextLayout);
              invalidateManualEvaluation(posterEvalGuardRef.current);
              setPosterLayout(cloned);
              manual.onPosterWorkingLayoutChange?.(cloned);
            },
            onShiftDurationsChange: (durations) => {
              invalidateManualEvaluation(posterEvalGuardRef.current);
              setPosterShiftDurations(durations);
            },
            onShiftStartTimeChange: setPosterShiftStartTime,
            onScheduleModeChange: setPosterScheduleMode,
            onFiammettaEnabledChange: (enabled) => {
              invalidateManualEvaluation(posterEvalGuardRef.current);
              setPosterFiammettaEnabled(enabled);
            },
            onDraftChange: (nextDraft) => {
              if (posterLastDraftRef.current !== null && !manualScheduleDraftContentEqual(posterLastDraftRef.current, nextDraft)) {
                invalidateManualEvaluation(posterEvalGuardRef.current);
              }
              posterLastDraftRef.current = nextDraft;
            },
            initialDraft: initial,
            restorationReady: true,
            onInitialDraftConsumed: () => setInitial(null),
            personalOperbox: manual.personalOperbox,
            result: posterResult,
            evaluationPending: posterEvaluationPending,
            onRestoreEvaluation: () => {},
            onEvaluate: async (input) => {
              const token = beginManualEvaluation(posterEvalGuardRef.current);
              setPosterEvaluationPending(true);
              try {
                const res = await manual.onEvaluate({
                  ...input,
                  layout: input.layout ?? activePosterLayout,
                  persistCache: false,
                });
                if (res && canCommitManualEvaluation(posterEvalGuardRef.current, token)) {
                  setPosterResult(res);
                  return res;
                }
                return undefined;
              } finally {
                if (
                  posterEvalGuardRef.current.latestSeq === token.seq
                  && posterEvalGuardRef.current.contextRevision === token.contextRevision
                ) {
                  setPosterEvaluationPending(false);
                }
              }
            },
            onPaperEvaluate: async (input) => {
              const token = beginManualEvaluation(posterEvalGuardRef.current);
              setPosterEvaluationPending(true);
              try {
                const res = await manual.onPaperEvaluate({
                  ...input,
                  layout: input.layout ?? activePosterLayout,
                  persistCache: false,
                });
                if (res && canCommitManualEvaluation(posterEvalGuardRef.current, token)) {
                  setPosterResult(res);
                  return res;
                }
                return undefined;
              } finally {
                if (
                  posterEvalGuardRef.current.latestSeq === token.seq
                  && posterEvalGuardRef.current.contextRevision === token.contextRevision
                ) {
                  setPosterEvaluationPending(false);
                }
              }
            },
          }
        : {})}
      initialPosterDocument={poster}
      onImportPoster={document => { void importPoster(document).catch(error => setError(error instanceof Error ? error.message : rawText.text(rawLocale, "loadFailed"))); }}
    />
  </>;
}
