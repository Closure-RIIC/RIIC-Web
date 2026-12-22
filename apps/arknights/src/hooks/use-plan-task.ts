"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  ApiClientError,
  cancelPlanTask,
  isRetryablePlanTaskError,
  pollPlanTask,
  type PlanTaskStatus,
  type PlanTaskSubmitData,
} from "@/api";
import {
  planTaskCancellationDecision,
  runPlanTaskPollAttempt,
  type PlanTaskFailureMeta,
} from "@/plan-task-cancellation";
import type { AppErrorCode, PublicPlanData, ResultStatus } from "@riic/arknights-domain/types";

const STORAGE_KEY = "aic-plan-task-v1";
const MANUAL_QUERY_INTERVAL_MS = 1_000;

export type PlanTaskUiState = {
  taskId: string | null;
  status: PlanTaskStatus | null;
  queuePosition: number | null;
  etaSeconds: number | null;
  pollStopped: boolean;
  result: PublicPlanData | null;
  error: string | null;
  errorCode: AppErrorCode | null;
  diagnosticId: string | null;
};

export type PlanTaskDoneMeta = {
  submittedRotationKey?: string;
};

export type PlanTaskMessages = {
  legacyRecalculationRequired: string;
  noResult: string;
  taskAlreadyRunning: string;
  cancelled: string;
  cancelPending: string;
};

const DEFAULT_PLAN_TASK_MESSAGES: PlanTaskMessages = {
  legacyRecalculationRequired: "Legacy schedule result requires recalculation.",
  noResult: "Schedule task completed with no result.",
  taskAlreadyRunning: "A schedule task is already in progress.",
  cancelled: "Task cancelled.",
  cancelPending: "Cancel confirmation pending; polling continues.",
};

type PlanTaskOptions = {
  onDone: (result: PublicPlanData, meta?: PlanTaskDoneMeta) => void;
  onFailed: (message: string, detail?: PlanTaskFailureMeta) => void;
  onLegacyRecalculationRequired?: () => void;
  messages?: Partial<PlanTaskMessages>;
  /** Disable persistence for secondary task flows that cannot be restored without their local context. */
  storageKey?: string | null;
  /** Secondary flows can release their local wait when authentication expires. */
  rejectOnAuthPause?: boolean;
};

function readStoredTask(storageKey: string | null): { taskId: string; submittedRotationKey?: string } | null {
  if (!storageKey) return null;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { taskId?: unknown; submittedRotationKey?: unknown };
    if (typeof parsed.taskId !== "string" || !parsed.taskId) return null;
    return {
      taskId: parsed.taskId,
      ...(typeof parsed.submittedRotationKey === "string" && parsed.submittedRotationKey
        ? { submittedRotationKey: parsed.submittedRotationKey }
        : {}),
    };
  } catch {
    return null;
  }
}

function writeStoredTask(storageKey: string | null, taskId: string, submittedRotationKey?: string) {
  if (!storageKey) return;
  try {
    localStorage.setItem(storageKey, JSON.stringify({
      taskId,
      savedAt: Date.now(),
      ...(submittedRotationKey ? { submittedRotationKey } : {}),
    }));
  } catch {
    // localStorage 不可用时降级为纯内存轮询。
  }
}

function clearStoredTaskId(storageKey: string | null) {
  if (!storageKey) return;
  try {
    localStorage.removeItem(storageKey);
  } catch {
    // ignore
  }
}

export function usePlanTask({
  onDone,
  onFailed,
  onLegacyRecalculationRequired,
  messages,
  storageKey,
  rejectOnAuthPause = false,
}: PlanTaskOptions) {
  const taskStorageKey = storageKey === undefined ? STORAGE_KEY : storageKey;
  const [state, setState] = useState<PlanTaskUiState>({
    taskId: null,
    status: null,
    queuePosition: null,
    etaSeconds: null,
    pollStopped: false,
    result: null,
    error: null,
    errorCode: null,
    diagnosticId: null,
  });
  const [resumeDisabled, setResumeDisabled] = useState(false);
  const [resumeCountdown, setResumeCountdown] = useState(0);

  const taskIdRef = useRef<string | null>(null);
  const submittedRotationKeyRef = useRef<string | undefined>(undefined);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cooldownRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const onDoneRef = useRef(onDone);
  const onFailedRef = useRef(onFailed);
  const onLegacyRef = useRef(onLegacyRecalculationRequired);
  const resolvedMessages: PlanTaskMessages = {
    ...DEFAULT_PLAN_TASK_MESSAGES,
    ...messages,
  };
  const messagesRef = useRef(resolvedMessages);
  useEffect(() => {
    messagesRef.current = {
      ...DEFAULT_PLAN_TASK_MESSAGES,
      ...messages,
    };
  }, [messages]);
  const waiterRef = useRef<{
    resolve: (result: PublicPlanData) => void;
    reject: (reason: Error) => void;
  } | null>(null);
  const restoredRef = useRef(false);
  const inFlightRef = useRef(new Set<string>());
  const retryAfterUntilRef = useRef(0);
  const manualQueryUntilRef = useRef(0);
  const networkStoppedRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    onDoneRef.current = onDone;
  }, [onDone]);
  useEffect(() => {
    onFailedRef.current = onFailed;
  }, [onFailed]);
  useEffect(() => {
    onLegacyRef.current = onLegacyRecalculationRequired;
  }, [onLegacyRecalculationRequired]);

  const clearTimer = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const stopResumeCooldown = useCallback(() => {
    if (cooldownRef.current) {
      clearInterval(cooldownRef.current);
      cooldownRef.current = null;
    }
    setResumeDisabled(false);
    setResumeCountdown(0);
  }, []);

  const startResumeCooldown = useCallback((until: number) => {
    if (cooldownRef.current) clearInterval(cooldownRef.current);
    setResumeDisabled(true);
    setResumeCountdown(Math.max(0, Math.ceil((until - Date.now()) / 1_000)));
    cooldownRef.current = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((until - Date.now()) / 1_000));
      setResumeCountdown(remaining);
      if (!remaining) stopResumeCooldown();
    }, 1_000);
  }, [stopResumeCooldown]);

  const resolveWaiter = useCallback((result: PublicPlanData) => {
    const waiter = waiterRef.current;
    waiterRef.current = null;
    waiter?.resolve(result);
  }, []);

  const rejectWaiter = useCallback((
    message: string,
    options?: PlanTaskFailureMeta & { retryable?: boolean },
  ) => {
    const waiter = waiterRef.current;
    waiterRef.current = null;
    if (!waiter) return;
    const code: AppErrorCode = options?.errorCode ?? "AIC-PLAN-3004";
    const retryable = options?.retryable ?? isRetryablePlanTaskError(code, message);
    waiter.reject(new ApiClientError({
      code,
      message,
      ...(options?.diagnosticId ? { diagnosticId: options.diagnosticId } : {}),
      retryable,
    }));
  }, []);

  const finish = useCallback((next: Partial<PlanTaskUiState> & { status: PlanTaskStatus | null }) => {
    clearTimer();
    stopResumeCooldown();
    clearStoredTaskId(taskStorageKey);
    taskIdRef.current = null;
    submittedRotationKeyRef.current = undefined;
    networkStoppedRef.current = false;
    setState((current) => ({
      ...current,
      taskId: null,
      queuePosition: null,
      etaSeconds: null,
      pollStopped: false,
      result: null,
      error: null,
      errorCode: null,
      diagnosticId: null,
      ...next,
    }));
  }, [clearTimer, stopResumeCooldown, taskStorageKey]);

  // Detach local observation only; this does not claim the server task was cancelled.
  const detach = useCallback(() => {
    if (!taskIdRef.current && !waiterRef.current) return;
    finish({ status: null });
    retryAfterUntilRef.current = 0;
    manualQueryUntilRef.current = 0;
    rejectWaiter("Task context changed.", { errorCode: "AIC-PLAN-3001", retryable: false });
  }, [finish, rejectWaiter]);

  const pollOnceRef = useRef<(taskId: string, attempt: number) => Promise<void>>(async () => undefined);
  const schedulePoll = useCallback((taskId: string, attempt: number, delayMs: number) => {
    clearTimer();
    timerRef.current = setTimeout(() => void pollOnceRef.current(taskId, attempt), delayMs);
  }, [clearTimer]);
  const pollOnce = useCallback(async (taskId: string, attempt: number) => {
    if (!mountedRef.current || taskIdRef.current !== taskId || inFlightRef.current.has(taskId)) return;
    const remaining = retryAfterUntilRef.current - Date.now();
    if (remaining > 0) {
      schedulePoll(taskId, attempt, remaining);
      return;
    }
    inFlightRef.current.add(taskId);
    try {
      await runPlanTaskPollAttempt(taskId, attempt, {
        poll: pollPlanTask,
        isCurrent: (candidate) => mountedRef.current && taskIdRef.current === candidate,
        errorCode: (error) => error instanceof ApiClientError ? error.code : null,
        retryAfterMs: (error) => {
          const seconds = error instanceof ApiClientError ? error.retryAfterSeconds : undefined;
          if (!seconds || !Number.isFinite(seconds) || seconds < 0) return 0;
          const delay = seconds * 1_000;
          retryAfterUntilRef.current = Math.max(retryAfterUntilRef.current, Date.now() + delay);
          startResumeCooldown(retryAfterUntilRef.current);
          return delay;
        },
        finishDone: (result, resultStatus?: ResultStatus) => {
          const submittedRotationKey = submittedRotationKeyRef.current;
          if (resultStatus === "legacy_recalculation_required") {
            const message = messagesRef.current.legacyRecalculationRequired;
            finish({ status: "done", result: null, error: null });
            onLegacyRef.current?.();
            rejectWaiter(message, { errorCode: "AIC-PLAN-3004", retryable: false });
            return;
          }
          if (!result) {
            const message = messagesRef.current.noResult;
            finish({ status: "failed", error: message, errorCode: "AIC-PLAN-3004", diagnosticId: null });
            onFailedRef.current(message, { errorCode: "AIC-PLAN-3004" });
            rejectWaiter(message, { errorCode: "AIC-PLAN-3004", retryable: true });
            return;
          }
          finish({ status: "done", result, error: null });
          onDoneRef.current(result, submittedRotationKey ? { submittedRotationKey } : undefined);
          resolveWaiter(result);
        },
        finishTerminal: (status, message, notifyFailure, meta) => {
          const resolvedCode: AppErrorCode | undefined = status === "cancelled"
            ? "AIC-PLAN-3001"
            : meta?.errorCode;
          const failureDetail: PlanTaskFailureMeta = {
            ...(meta?.errorCode ? { errorCode: meta.errorCode } : {}),
            ...(meta?.diagnosticId ? { diagnosticId: meta.diagnosticId } : {}),
          };
          finish({
            status,
            error: message,
            errorCode: resolvedCode ?? null,
            diagnosticId: meta?.diagnosticId ?? null,
          });
          if (notifyFailure) onFailedRef.current(message, failureDetail);
          rejectWaiter(message, {
            errorCode: resolvedCode ?? "AIC-PLAN-3004",
            diagnosticId: meta?.diagnosticId,
            ...(status === "cancelled" ? { retryable: false } : {}),
          });
        },
        continueActive: (decision) => setState((current) => ({
          ...current,
          status: decision.status,
          queuePosition: decision.queuePosition ?? current.queuePosition,
          etaSeconds: decision.etaSeconds ?? current.etaSeconds,
          pollStopped: false,
        })),
        schedule: schedulePoll,
        pause: (message, meta) => {
          if (rejectOnAuthPause) {
            finish({ status: "failed", error: message, errorCode: meta?.errorCode ?? "AIC-AUTH-2008", diagnosticId: null });
            rejectWaiter(message, { errorCode: meta?.errorCode ?? "AIC-AUTH-2008", retryable: false });
            return;
          }
          clearTimer();
          networkStoppedRef.current = false;
          setState((current) => ({ ...current, error: message, errorCode: meta?.errorCode ?? null, diagnosticId: null }));
        },
        stop: (message, recoverOnNetwork, meta) => {
          networkStoppedRef.current = recoverOnNetwork;
          setState((current) => ({
            ...current,
            pollStopped: true,
            error: message,
            errorCode: meta?.errorCode ?? null,
            diagnosticId: null,
          }));
        },
      });
    } finally {
      inFlightRef.current.delete(taskId);
    }
  }, [clearTimer, finish, rejectOnAuthPause, rejectWaiter, resolveWaiter, schedulePoll, startResumeCooldown]);
  useEffect(() => {
    pollOnceRef.current = pollOnce;
  }, [pollOnce]);

  const begin = useCallback((
    submitted: string | Exclude<PlanTaskSubmitData, { status: "done" }>,
    options?: PlanTaskDoneMeta,
  ) => {
    const initial = typeof submitted === "string"
      ? { taskId: submitted, status: "pending" as const, queuePosition: 1, etaSeconds: 3 }
      : submitted;
    const { taskId } = initial;
    clearTimer();
    stopResumeCooldown();
    taskIdRef.current = taskId;
    submittedRotationKeyRef.current = options?.submittedRotationKey;
    networkStoppedRef.current = false;
    writeStoredTask(taskStorageKey, taskId, options?.submittedRotationKey);
    setState({
      taskId,
      status: initial.status,
      queuePosition: initial.queuePosition ?? null,
      etaSeconds: initial.etaSeconds ?? null,
      pollStopped: false,
      result: null,
      error: null,
      errorCode: null,
      diagnosticId: null,
    });
    void pollOnce(taskId, 0);
  }, [clearTimer, pollOnce, stopResumeCooldown, taskStorageKey]);

  const complete = useCallback((result: PublicPlanData, options?: PlanTaskDoneMeta) => {
    finish({ status: "done", result, error: null });
    onDoneRef.current(result, options?.submittedRotationKey ? { submittedRotationKey: options.submittedRotationKey } : undefined);
  }, [finish]);

  const run = useCallback((submitted: PlanTaskSubmitData, options?: PlanTaskDoneMeta): Promise<PublicPlanData> => {
    if (submitted.status === "done") {
      complete(submitted.result, options);
      return Promise.resolve(submitted.result);
    }
    if (waiterRef.current || taskIdRef.current) {
      return Promise.reject(new ApiClientError({
        code: "AIC-PLAN-3005",
        message: messagesRef.current.taskAlreadyRunning,
        retryable: false,
      }));
    }
    return new Promise<PublicPlanData>((resolve, reject) => {
      waiterRef.current = { resolve, reject };
      begin(submitted, options);
    });
  }, [begin, complete]);

  const resume = useCallback(() => {
    const taskId = taskIdRef.current;
    if (!taskId || inFlightRef.current.has(taskId)
      || Date.now() < Math.max(retryAfterUntilRef.current, manualQueryUntilRef.current)) return;
    manualQueryUntilRef.current = Date.now() + MANUAL_QUERY_INTERVAL_MS;
    startResumeCooldown(manualQueryUntilRef.current);
    networkStoppedRef.current = false;
    clearTimer();
    setState((current) => ({ ...current, pollStopped: false, error: null, errorCode: null, diagnosticId: null }));
    void pollOnce(taskId, 0);
  }, [clearTimer, pollOnce, startResumeCooldown]);

  useEffect(() => {
    const recover = () => {
      if (networkStoppedRef.current) resume();
    };
    const recoverWhenVisible = () => {
      if (document.visibilityState === "visible") recover();
    };
    window.addEventListener("online", recover);
    document.addEventListener("visibilitychange", recoverWhenVisible);
    return () => {
      window.removeEventListener("online", recover);
      document.removeEventListener("visibilitychange", recoverWhenVisible);
    };
  }, [resume]);

  const cancel = useCallback(async (): Promise<boolean> => {
    const taskId = taskIdRef.current;
    if (!taskId) return false;
    clearTimer();
    stopResumeCooldown();
    try {
      const response = await cancelPlanTask(taskId);
      if (taskIdRef.current !== taskId) return false;
      const decision = planTaskCancellationDecision(response);
      if (decision.clearTask) {
        finish({ status: "cancelled", error: null });
        rejectWaiter(messagesRef.current.cancelled, { errorCode: "AIC-PLAN-3001", retryable: false });
        return true;
      }
      setState((current) => ({
        ...current,
        pollStopped: false,
        error: decision.message,
      }));
    } catch {
      if (taskIdRef.current !== taskId) return false;
      setState((current) => ({
        ...current,
        pollStopped: false,
        error: messagesRef.current.cancelPending,
      }));
    }
    void pollOnceRef.current(taskId, 0);
    return false;
  }, [clearTimer, finish, rejectWaiter, stopResumeCooldown]);

  // 只在真正挂载（刷新/重新打开）时从 localStorage 恢复轮询；
  // 切换侧边栏子页面不触发恢复。
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    const stored = readStoredTask(taskStorageKey);
    if (stored) {
      begin(stored.taskId, stored.submittedRotationKey ? { submittedRotationKey: stored.submittedRotationKey } : undefined);
    }
  }, [begin, taskStorageKey]);

  // 卸载清理。
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimer();
      if (cooldownRef.current) clearInterval(cooldownRef.current);
    };
  }, [clearTimer]);

  return {
    ...state,
    resumeDisabled,
    resumeCountdown,
    begin,
    run,
    complete,
    resume,
    cancel,
    detach,
  };
}
