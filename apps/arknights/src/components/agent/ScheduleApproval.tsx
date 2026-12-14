"use client";

import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { useLocale } from "use-intl";
import { schedulePreview, type ScheduleInput } from "@riic/agent-tools-arknights/schedule";
import { createLocalizer } from "@riic/arknights-domain/i18n/localize";
import { Button } from "@/components/ui/button";
import type Messages from "../../../messages/zh-CN/AK_components_agent_AgentChat.json";

const ui = createLocalizer<typeof Messages>("AK_components_agent_AgentChat");
const selectClass = "min-h-9 min-w-0 max-w-full rounded-md border border-input bg-background px-2 py-1 text-sm text-foreground";
const layouts = ["243", "153", "252", "333", "342"] as const;
const roomLabels = {
  control_center: "facilityControl", trade_post: "facilityTrade", factory: "facilityFactory",
  power_plant: "facilityPower", dormitory: "facilityDorm", office: "facilityOffice",
  meeting_room: "facilityReception", workshop: "facilityWorkshop", training_room: "facilityTraining", recycle: "facilityRecycle",
} as const;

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
  const { layout, recipes, tradeOrders } = useMemo(() => schedulePreview(settings), [settings]);
  const factories = layout.rooms.filter(room => room.kind === "factory");
  const trades = layout.rooms.filter(room => room.kind === "trade_post");
  const shardsUnlocked = factories.some(room => room.level >= 3);
  const [running, setRunning] = useState(restored);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(restored);
  const [retry, setRetry] = useState(0);
  const pending = disabled || running || submitting;
  const handle = (state: string, result: unknown, savedProposal?: Record<string, unknown>) => {
    setError("");
    if (state === "completed") onDone(result);
    else if (state === "cancelled") onDone({ error: ui.text(locale, "solveCancelled") });
    else if (state === "failed") onDone({ error: ui.text(locale, "solveFailed") });
    else if (state === "unavailable") onDone({ error: ui.text(locale, "solveExpired") });
    else if (state !== "pending" && state !== "running") throw new Error("Invalid task state");
    setRunning(state === "running");
    setChecking(state === "running");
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
        updateStatus(data.state, data.result, data.proposal);
        failures = 0;
        if (data.state !== "running") return;
      } catch {
        if (controller.signal.aborted) return;
        if (++failures >= 3) {
          setError(ui.text(locale, "approvalUnavailable"));
          setChecking(false);
          return;
        }
      }
      timer = setTimeout(check, 3000);
    }
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [checking, submitting, thread, taskId, locale, retry]);

  async function submit(approve: boolean) {
    setSubmitting(true);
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
      handle(data.state, data.result, data.proposal);
    } catch {
      setRunning(true);
      setChecking(true);
    } finally { setSubmitting(false); }
  }

  return <fieldset aria-busy={running || submitting} className="my-3 grid min-w-0 max-w-full gap-4 rounded-xl border border-border bg-card p-4 text-sm text-card-foreground shadow-sm">
    <legend className="px-1 font-semibold">{ui.text(locale, "approveSolve")}</legend>
    <div className="grid grid-cols-2 gap-2">
      <label className="grid min-w-0 gap-1">{ui.text(locale, "solveLayout")}
        <select disabled={pending} className={selectClass} value={settings.layoutPreset}
          onChange={e => setSettings({ ...settings, layoutPreset: e.target.value as ScheduleInput["layoutPreset"], manufactureRecipes: undefined, tradeOrders: undefined })}>
          {layouts.map(value => <option key={value}>{value}</option>)}
        </select>
      </label>
      <label className="grid min-w-0 gap-1">{ui.text(locale, "solveRoster")}
        <select disabled={pending} className={selectClass} value={settings.boxSource}
          onChange={e => setSettings({ ...settings, boxSource: e.target.value as ScheduleInput["boxSource"] })}>
          <option value="skland">{ui.text(locale, "rosterSkland")}</option>
          <option value="maa">{ui.text(locale, "rosterMaa")}</option>
          <option value="sample">{ui.text(locale, "rosterSample")}</option>
        </select>
      </label>
      <label className="grid min-w-0 gap-1">{ui.text(locale, "solveMode")}
        <select disabled={pending} className={selectClass} value={settings.scene}
          onChange={e => setSettings({ ...settings, scene: e.target.value as ScheduleInput["scene"], manufactureRecipes: undefined, tradeOrders: undefined })}>
          <option value="balanced">{ui.text(locale, "modeBalanced")}</option>
          <option value="money">{ui.text(locale, "modeMoney")}</option>
          <option value="orundum">{ui.text(locale, "modeOrundum")}</option>
        </select>
      </label>
      <label className="grid min-w-0 gap-1">{ui.text(locale, "solveRotation")}
        <select disabled={pending} className={selectClass} value={settings.rotation}
          onChange={e => setSettings({ ...settings, rotation: e.target.value as ScheduleInput["rotation"] })}>
          <option value="single_24">24 h</option><option value="abc_12_6_6">12 / 6 / 6 h</option>
          <option value="abc_12_12_12">12 / 12 / 12 h</option><option value="main_backup_12_12">{ui.text(locale, "alternateTeams")}</option>
        </select>
      </label>
    </div>
    <fieldset className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2" disabled={pending}>
      <legend className="mb-2 font-medium">{ui.text(locale, "recipesLabel")}</legend>
      {recipes.map((value, i) => <label key={factories[i].id} className="grid min-w-0 gap-1 rounded-md bg-muted/50 p-2">
        <span>{ui.text(locale, "facilityFactory")} {i + 1} · Lv.{factories[i].level}</span>
        <select className={selectClass} value={value}
        aria-label={ui.text(locale, "recipesLabel") + " " + (i + 1)}
        onChange={e => setSettings({ ...settings, manufactureRecipes: recipes.map((item, index) => i === index ? e.target.value as typeof value : item) as ScheduleInput["manufactureRecipes"] })}>
        <option value="gold">{ui.text(locale, "makeGold")}</option>
        <option value="battle_record">{ui.text(locale, "makeRecords")}</option>
        <option value="originium" disabled={!shardsUnlocked}>{ui.text(locale, "makeShards")}</option>
      </select></label>)}
    </fieldset>
    <fieldset className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2" disabled={pending}>
      <legend className="mb-2 font-medium">{ui.text(locale, "ordersLabel")}</legend>
      {tradeOrders.map((value, i) => <label key={trades[i].id} className="grid min-w-0 gap-1 rounded-md bg-muted/50 p-2">
        <span>{ui.text(locale, "facilityTrade")} {i + 1} · Lv.{trades[i].level}</span>
        <select className={selectClass} value={value}
        aria-label={ui.text(locale, "ordersLabel") + " " + (i + 1)}
        onChange={e => setSettings({ ...settings, tradeOrders: tradeOrders.map((item, index) => i === index ? e.target.value as typeof value : item) })}>
        <option value="gold">{ui.text(locale, "tradeGold")}</option>
        <option value="originium" disabled={trades[i].level < 3}>{ui.text(locale, "tradeShards")}</option>
      </select></label>)}
    </fieldset>
    <details className="rounded-md border p-2">
      <summary className="cursor-pointer font-medium">{ui.text(locale, "facilityLevels")}</summary>
      <ul className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
        {layout.rooms.map(room => <li key={room.id} className="flex justify-between gap-2">
          <span>{ui.text(locale, roomLabels[room.kind])}</span><span className="tabular-nums">Lv.{room.level}</span>
        </li>)}
      </ul>
    </details>
    {settings.scene === "orundum" && (!recipes.includes("originium") || !tradeOrders.includes("originium")) &&
      <p className="rounded-md bg-amber-500/10 p-2 text-amber-800 dark:text-amber-300">{ui.text(locale, "noOrundum")}</p>}
    <label><input type="checkbox" disabled={pending} checked={settings.fiammettaEnable}
      onChange={e => setSettings({ ...settings, fiammettaEnable: e.target.checked })} /> {ui.text(locale, "useFiammetta")}</label>
    <div className="flex flex-wrap items-center gap-2">
      <strong className="rounded-md bg-primary/10 px-2 py-1 text-primary">{String(proposal.points)} {ui.text(locale, "solvePoints")}</strong>
      {running && !checking
        ? <Button type="button" size="sm" onClick={() => { setChecking(true); setRetry(value => value + 1); }}>{ui.text(locale, "solveCheck")}</Button>
        : <Button type="button" size="sm" disabled={pending} onClick={() => void submit(true)}>
          {running || submitting ? ui.text(locale, "solveRunning") : ui.text(locale, "confirmSolve")}
        </Button>}
      <Button type="button" size="sm" variant="outline" disabled={disabled || submitting} onClick={() => void submit(false)}>{ui.text(locale, "cancelSolve")}</Button>
    </div>
    {error && <p role="alert">{error}</p>}
  </fieldset>;
}
