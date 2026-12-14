import { useEffect, useMemo, useState } from "react";
import { useLocale } from "use-intl";
import type { AgentResumeDecision, AgentSuspendedPayload } from "@riic/contracts/agent";
import { createLocalizer as createUiLocalizer } from "@riic/arknights-domain/i18n/localize";
import type UiMessages from "../../../messages/zh-CN/AK_components_agent_AgentChat.json";
import { Button } from "@/components/ui/button";
import type { AgentConfirmSubmit } from "@/agent-runtime";
import type { confirmationFinalStatus } from "@/agent-run-recovery";

const uiText = createUiLocalizer<typeof UiMessages>("AK_components_agent_AgentChat");

const ROTATION_OPTIONS = [
  { value: "abc_12_12_12", label: "ABC 12/12/12" },
  { value: "abc_12_6_6", label: "ABC 12/6/6" },
  { value: "main_backup_12_12", label: "Main/Backup 12/12" },
  { value: "single_24", label: "24h" },
] as const;

export function AgentConfirmCard({
  payload,
  disabled = false,
  submitting = false,
  resolvedDecision,
  finalStatus,
  error,
  onRefreshStatus,
  onSubmit,
}: {
  payload: AgentSuspendedPayload;
  disabled?: boolean;
  submitting?: boolean;
  resolvedDecision?: AgentResumeDecision;
  finalStatus?: ReturnType<typeof confirmationFinalStatus>;
  error?: string | null;
  onRefreshStatus?: () => Promise<void> | void;
  onSubmit: (submission: AgentConfirmSubmit) => Promise<void> | void;
}) {
  const locale = useLocale();
  const editable = useMemo(() => new Set(payload.editableFields), [payload.editableFields]);
  const assumed = useMemo(() => new Set(payload.assumedFields ?? []), [payload.assumedFields]);
  const initial = payload.proposedConfig;

  const [draft, setDraft] = useState<Record<string, string>>({});
  const values = useMemo(() => ({
    ...Object.fromEntries(Object.entries(initial).map(([key, value]) => [key, String(value)])),
    ...(!resolvedDecision && !finalStatus ? draft : {}),
  }), [initial, draft, resolvedDecision, finalStatus]);
  const [expired, setExpired] = useState(false);

  useEffect(() => {
    const expiresAtMs = Date.parse(payload.expiresAt);
    if (!Number.isFinite(expiresAtMs)) { setExpired(false); return; }
    const remaining = expiresAtMs - Date.now();
    if (remaining <= 0) { setExpired(true); return; }
    setExpired(false);
    const timer = window.setTimeout(() => setExpired(true), Math.min(remaining, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [payload.expiresAt]);

  const patch = useMemo(() => {
    const next: Record<string, string> = {};
    for (const field of payload.editableFields) {
      if (field in values && values[field] !== String(initial[field] ?? "")) {
        next[field] = values[field];
      }
    }
    return next;
  }, [initial, payload.editableFields, values]);

  const modified = Object.keys(patch).length > 0;
  const preview = payload.previews?.[`${values.layout}/${values.recipe}`];
  const locked = Boolean(resolvedDecision || finalStatus || onRefreshStatus) || submitting || disabled || expired;

  const handleAction = async (decision: AgentResumeDecision) => {
    if (locked) return;
    await onSubmit({
      runId: payload.taskRunId,
      toolCallId: payload.toolCallId,
      decision,
      ...(decision === "modify" ? { patch } : {}),
      idempotencyKey: `resume:${crypto.randomUUID()}`,
    });
  };

  const renderField = (field: "layout" | "rotation" | "boxSource" | "recipe") => {
    if (!(field in initial) && !editable.has(field)) return null;
    const isEditable = editable.has(field) && !locked;
    const isAssumed = assumed.has(field);
    const labelKey = field === "layout" ? "confirmCardFieldLayout"
      : field === "rotation" ? "confirmCardFieldRotation"
        : field === "boxSource" ? "confirmCardFieldBoxSource"
          : "confirmCardFieldRecipe";

    const options = field === "layout"
      ? [...new Set([initial.layout, ...Object.keys(payload.previews ?? {}).map(key => key.split("/")[0])])]
        .flatMap(value => typeof value === "string" && value ? [{ value, label: value }] : [])
      : field === "rotation"
        ? ROTATION_OPTIONS
        : field === "boxSource"
          ? [
              { value: "skland", label: uiText.text(locale, "confirmCardBoxSkland") },
              { value: "maa", label: uiText.text(locale, "confirmCardBoxMaa") },
              { value: "sample", label: uiText.text(locale, "confirmCardBoxSample") },
            ]
          : [
              { value: "balanced", label: uiText.text(locale, "confirmCardRecipeBalanced") },
              { value: "orundum", label: uiText.text(locale, "confirmCardRecipeOrundum") },
              { value: "money", label: uiText.text(locale, "confirmCardRecipeMoney") },
            ];

    return (
      <label key={field} className="grid gap-1 text-xs">
        <span className="flex items-center gap-1.5 text-muted-foreground">
          <span>{uiText.text(locale, labelKey)}</span>
          {isAssumed ? <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">{uiText.text(locale, "confirmCardAssumedBadge")}</span> : null}
        </span>
        <select
          className="h-8 rounded-md border border-input bg-background px-2 text-xs disabled:opacity-60"
          value={values[field] ?? String(initial[field] ?? "")}
          disabled={!isEditable}
          onChange={event => setDraft(prev => ({ ...prev, [field]: event.target.value }))}
          data-confirm-field={field}
        >
          {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>
    );
  };

  return (
    <section
      aria-label={uiText.text(locale, "confirmCardTitle")}
      data-agent-confirm-card
      data-task-run-id={payload.taskRunId}
      className="grid gap-3 rounded-lg border border-amber-500/35 bg-amber-500/5 p-3.5 text-sm shadow-xs"
    >
      <div className="grid gap-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold">{uiText.text(locale, "confirmCardTitle")}</h3>
          {typeof payload.estimatedPoints === "number" ? (
            <span className="text-[11px] text-muted-foreground">
              {uiText.text(locale, "confirmCardEstimatedPoints", { points: payload.estimatedPoints })}
            </span>
          ) : null}
        </div>
        {!preview && !modified ? <p className="text-xs leading-5 text-muted-foreground">{payload.summary}</p> : null}
      </div>

      <div className="grid gap-2.5 sm:grid-cols-2">
        {renderField("layout")}
        {renderField("rotation")}
        {renderField("boxSource")}
        {renderField("recipe")}
      </div>

      {preview ? <ul aria-live="polite" data-confirm-layout={values.layout}
        className="grid gap-x-3 gap-y-1 border-t border-amber-500/25 pt-2 text-xs leading-5 tabular-nums sm:grid-cols-2">
        {preview.map(line => <li className="break-words" key={line}>{line}</li>)}
      </ul> : null}

      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}

      {finalStatus === "expired" ? (
        <p role="status" className="text-xs text-muted-foreground">{uiText.text(locale, "confirmCardExpired")}</p>
      ) : finalStatus === "failed" || finalStatus === "unavailable" || (finalStatus === "cancelled" && resolvedDecision !== "cancel") ? (
        <p role="status" className="text-xs text-muted-foreground">{uiText.text(locale, finalStatus === "unavailable" ? "confirmCardUnavailable" : "confirmCardFailed")}</p>
      ) : resolvedDecision && !onRefreshStatus ? (
        <p role="status" className="text-xs font-medium text-muted-foreground" data-confirm-resolved={resolvedDecision}>
          {uiText.text(
            locale,
            resolvedDecision === "cancel" ? "confirmCardResolvedCancel"
              : resolvedDecision === "modify" ? "confirmCardResolvedModify"
                : "confirmCardResolvedConfirm",
          )}
        </p>
      ) : onRefreshStatus ? (
        <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => { void onRefreshStatus(); }} data-confirm-refresh>
          {uiText.text(locale, submitting ? "confirmCardSubmitting" : "confirmCardRefreshStatus")}
        </Button>
      ) : expired ? (
        <p role="status" className="text-xs text-muted-foreground">{uiText.text(locale, "confirmCardExpired")}</p>
      ) : finalStatus ? null : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={locked}
            onClick={() => { void handleAction(modified ? "modify" : "confirm"); }}
            data-confirm-action={modified ? "modify" : "confirm"}
          >
            {submitting
              ? uiText.text(locale, "confirmCardSubmitting")
              : uiText.text(locale, modified ? "confirmCardModifyAndConfirm" : "confirmCardConfirm")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={locked}
            onClick={() => { void handleAction("cancel"); }}
            data-confirm-action="cancel"
          >
            {uiText.text(locale, "confirmCardCancel")}
          </Button>
        </div>
      )}
    </section>
  );
}
