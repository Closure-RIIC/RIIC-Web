"use client";

import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { useLocale } from "use-intl";
import { schedulePreview, type ScheduleInput } from "@riic/agent-tools-arknights/schedule";
import { createLocalizer } from "@riic/arknights-domain/i18n/localize";
import { LoaderCircle } from "lucide-react";
import { ROTATION_OPTIONS } from "@riic/arknights-domain/rotation-settings";
import { rotationDisplayLabel } from "@/rotation-presentation";
import { Button } from "@/components/ui/button";
import type Messages from "../../../messages/zh-CN/AK_components_agent_AgentChat.json";

const ui = createLocalizer<typeof Messages>("AK_components_agent_AgentChat");

function summary(items: string[]) {
  return [...new Set(items)].map(label => {
    const count = items.filter(item => item === label).length;
    return count === 1 ? label : label + " × " + count;
  }).join(" · ");
}
const layouts = ["243", "153", "252", "333", "342"] as const;
function proposalSettings(proposal: Record<string, unknown>): ScheduleInput {
  return {
    layoutPreset: layouts.find(value => value === proposal.layoutPreset) ?? "243",
    scene: proposal.scene === "orundum" || proposal.scene === "money" ? proposal.scene : "balanced",
    boxSource: proposal.boxSource === "skland" || proposal.boxSource === "maa" ? proposal.boxSource : "sample",
    rotation: (proposal.rotation ?? "abc_12_12_12") as ScheduleInput["rotation"],
    fiammettaEnable: proposal.fiammettaEnable === true,
    manufactureRecipes: Array.isArray(proposal.manufactureRecipes) ? proposal.manufactureRecipes : undefined,
    tradeOrders: Array.isArray(proposal.tradeOrders) ? proposal.tradeOrders : undefined,
  };
}

export function ScheduleApproval({ thread, taskId, proposal, disabled, restored, onDone }: {
  thread: string; taskId: string; proposal: Record<string, unknown>; disabled: boolean; restored: boolean;
  onDone: (output: unknown) => void;
}) {
  const locale = useLocale();
  const [settings, setSettings] = useState<ScheduleInput>(() => proposalSettings(proposal));
  const { recipes, tradeOrders, missingOrundum } = useMemo(() => schedulePreview(settings), [settings]);
  const [phase, setPhase] = useState<"verifying" | "pending" | "running">(restored ? "verifying" : "pending");
  const [submitting, setSubmitting] = useState<"approve" | "cancel" | null>(null);
  const [error, setError] = useState("");
  const checking = phase !== "pending" && !error;
  const pending = disabled || phase !== "pending" || !!submitting;
  const handle = (state: string, result: unknown, savedProposal?: Record<string, unknown>, replaced?: boolean) => {
    setError("");
    if (state === "completed") onDone(result);
    else if (state === "cancelled") onDone({ taskId, taskState: "cancelled", replaced: replaced === true });
    else if (state === "failed") onDone({ error: ui.text(locale, "solveFailed") });
    else if (state === "unavailable") onDone({ error: ui.text(locale, "solveExpired") });
    else if (state !== "pending" && state !== "running") throw new Error("Invalid task state");
    else setPhase(state);
    if (savedProposal && (state === "running" || state === "pending")) setSettings(proposalSettings(savedProposal));
  };
  const updateStatus = useEffectEvent(handle);

  // A refresh or an ambiguous transport failure must only read the current
  // state. Never turn a reconnect into a second approval.
  useEffect(() => {
    if (!checking || submitting) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    async function check() {
      try {
        const response = await fetch("/api/agent/confirm", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ thread, taskId }), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
        });
        if (!response.ok) throw new Error("Could not read task");
        const { data } = await response.json();
        if (controller.signal.aborted) return;
        updateStatus(data.state, data.result, data.proposal, data.replaced);
        failures = 0;
        if (data.state !== "running") return;
      } catch {
        if (controller.signal.aborted) return;
        if (++failures >= 3) {
          setError(ui.text(locale, "approvalUnavailable"));
          return;
        }
      }
      timer = setTimeout(check, 3000);
    }
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [checking, submitting, thread, taskId, locale]);

  async function submit(approve: boolean) {
    setSubmitting(approve ? "approve" : "cancel");
    setError("");
    try {
      const response = await fetch("/api/agent/confirm", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ thread, taskId, patch: approve
          ? { ...settings, manufactureRecipes: recipes, tradeOrders } : null }),
        signal: AbortSignal.timeout(12_000),
      });
      const { data, error: problem } = await response.json();
      if (!response.ok) {
        if (response.status >= 500) throw new Error("Unknown submission outcome");
        setError(problem?.code === "AIC-BILLING-4101" ? ui.text(locale, "solveInsufficient") : ui.text(locale, "approvalUnavailable"));
        return;
      }
      handle(data.state, data.result, data.proposal, data.replaced);
    } catch {
      setPhase("verifying");
    } finally { setSubmitting(null); }
  }

  const rotation = ROTATION_OPTIONS.find(option => option.profile === settings.rotation) ?? ROTATION_OPTIONS.find(option => option.profile === "abc_12_12_12")!;
  const plan = ui.text(locale, "solveProposal", {
    layout: settings.layoutPreset ?? "243",
    goal: ui.text(locale, settings.scene === "money" ? "modeMoney" : settings.scene === "orundum" ? "modeOrundum" : "modeBalanced"),
    roster: ui.text(locale, settings.boxSource === "skland" ? "rosterSkland" : settings.boxSource === "maa" ? "rosterMaa" : "rosterSample"),
    rotation: rotationDisplayLabel(rotation.profile, locale),
    hours: rotation.durations.join("/"),
    products: summary(recipes.map(item => ui.text(locale, item === "gold" ? "makeGold" : item === "battle_record" ? "makeRecords" : "makeShards"))),
    orders: summary(tradeOrders.map(item => ui.text(locale, item === "gold" ? "tradeGold" : "tradeShards"))),
  });

  return <div role="group" aria-label={ui.text(locale, "approveSolve")} aria-busy={checking || !!submitting}
    className="min-w-0 max-w-prose space-y-2 text-sm leading-6">
    <p className="whitespace-pre-line">{plan}{settings.fiammettaEnable && <><br />{ui.text(locale, "useFiammetta")}</>}</p>
    {missingOrundum &&
      <p className="text-amber-800 dark:text-amber-300">{ui.text(locale, "noOrundum")}</p>}
    {phase === "pending" && !submitting && !missingOrundum && <p className="text-muted-foreground">{ui.text(locale, "solveAsk", { points: String(proposal.points) })}</p>}
    <div className="flex flex-wrap items-center gap-2">
      {phase !== "pending" && !checking
        ? <Button type="button" size="sm" onClick={() => setError("")}>{ui.text(locale, "solveCheck")}</Button>
        : checking || submitting
          ? <span role="status" className="inline-flex items-center gap-2 text-muted-foreground">
            <LoaderCircle size={15} aria-hidden="true" className="motion-safe:animate-spin" />
            {ui.text(locale, submitting === "cancel" ? "solveCancelling" : submitting === "approve" ? "solveSubmitting"
              : phase === "verifying" ? "solveVerifying" : "solveRunning")}
          </span>
          : !missingOrundum && <Button type="button" size="sm" disabled={pending} onClick={() => void submit(true)}>{ui.text(locale, "confirmSolve")}</Button>}
      {!submitting && <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => void submit(false)}>{ui.text(locale, "cancelSolve")}</Button>}
    </div>
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </div>;
}
