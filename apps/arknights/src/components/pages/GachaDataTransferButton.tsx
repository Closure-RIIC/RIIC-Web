"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Download, FileUp, LoaderCircle, RefreshCw, Undo2, Upload } from "lucide-react";
import { useLocale } from "use-intl";
import { createLocalizer } from "@riic/arknights-domain/i18n/localize";
import type { GachaHistory } from "@riic/arknights-domain/gacha-history";
import {
  ArkGachaPoolConflict,
  exportGachaHistory,
  inspectGachaTransferPreview,
  type DetectedGachaFormat,
} from "@riic/arknights-domain/gacha-transfer";
import type Messages from "../../../messages/zh-CN/AK_Raw_components_pages_GachaHistoryPage.json";
import { SetupActionButton } from "@/components/setup/SetupActionButton";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import styles from "./GachaHistoryPage.module.css";

const t = createLocalizer<typeof Messages>("AK_Raw_components_pages_GachaHistoryPage");
const FORMAT_KEYS: Record<DetectedGachaFormat, keyof typeof Messages> = {
  "riic-web": "formatRiicWeb",
  heybox: "formatHeybox",
  arkgacha: "formatArkgacha",
  "hypergryph-raw": "formatHypergryphRaw",
};
const DATE_FMT = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });

type ImportSummary = {
  detectedFormat: DetectedGachaFormat;
  parsedCount: number;
  addedCount: number;
  skippedDuplicateCount: number;
  discarded: boolean;
};
type ImportBatch = { id: string; importedAt: string; recordCount: number };
type Feedback = { error?: string; summary?: ImportSummary; undone?: boolean } | null;

export type GachaArchive = GachaHistory & { importSummary?: ImportSummary; importBatches: ImportBatch[] };
export type GachaTransferAction = { action: "import"; payload: unknown } | { action: "undo-import"; batchId: string };
export type ArkGachaCredentials = { mode: "manual"; token: string } | { mode: "skland" };

export function GachaDataTransferButtons({
  uid, canReuseSkland, history, importBatches, className, disabled = false, onMutate, onSyncArkGacha,
}: {
  uid: string;
  canReuseSkland: boolean;
  history: GachaHistory | null;
  importBatches: ImportBatch[];
  className: string;
  disabled?: boolean;
  onMutate: (action: GachaTransferAction) => Promise<GachaArchive | null | undefined>;
  onSyncArkGacha: (credentials: ArkGachaCredentials, signal: AbortSignal, onPosition: (position?: number) => void) => Promise<GachaArchive | undefined>;
}) {
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [exportConflict, setExportConflict] = useState(false);
  const [tab, setTab] = useState<"import" | "arkgacha">("import");
  const [mode, setMode] = useState<ArkGachaCredentials["mode"] | null>(null);
  const [token, setToken] = useState("");
  const [consent, setConsent] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [position, setPosition] = useState<number>();
  const [rawText, setRawText] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const syncController = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => () => syncController.current?.abort(), []);

  const parsedInput = useMemo(() => {
    const trimmed = rawText.trim();
    if (!trimmed) return null;
    try {
      const payload = JSON.parse(trimmed) as unknown;
      return { payload, preview: inspectGachaTransferPreview(payload), error: null };
    } catch (cause) {
      const error = cause instanceof SyntaxError || !(cause instanceof Error) ? t.text(locale, "importInvalidJson") : cause.message;
      return { payload: null, preview: null, error };
    }
  }, [rawText, locale]);

  const preview = parsedInput?.preview;
  const uidMismatch = Boolean(preview?.sourceUid && preview.sourceUid !== uid);
  const canSync = consent && (mode === "manual" ? Boolean(token.trim()) : mode === "skland" && canReuseSkland);
  const dateSpan = preview?.earliestTimestamp != null && preview.latestTimestamp != null
    ? `${DATE_FMT.format(preview.earliestTimestamp).replaceAll("/", ".")} – ${DATE_FMT.format(preview.latestTimestamp).replaceAll("/", ".")}`
    : null;

  function stopSync() {
    syncController.current?.abort();
    setToken("");
    setConsent(false);
    setPosition(undefined);
  }

  function resetDialog(nextOpen: boolean) {
    setOpen(nextOpen);
    if (!nextOpen) { stopSync(); setMode(null); setFeedback(null); }
  }

  async function syncArkGacha() {
    if (!canSync || !mode || disabled || submitting || syncController.current) return;
    const controller = new AbortController();
    syncController.current = controller;
    setSyncing(true);
    setFeedback(null);
    setToken("");
    setConsent(false);
    try {
      const result = await onSyncArkGacha(mode === "manual" ? { mode, token: token.trim() } : { mode }, controller.signal, setPosition);
      if (!controller.signal.aborted && result?.importSummary) setFeedback({ summary: result.importSummary });
    } catch (cause) {
      if (!controller.signal.aborted) setFeedback({ error: cause instanceof Error ? cause.message : t.text(locale, "arkGachaFailed") });
    } finally {
      syncController.current = null;
      setSyncing(false);
      setPosition(undefined);
    }
  }

  async function submit(action: GachaTransferAction) {
    setSubmitting(true);
    setFeedback(null);
    try {
      const result = await onMutate(action);
      if (result === undefined) return;
      if (action.action === "undo-import") setFeedback({ undone: true });
      else if (result?.importSummary) setFeedback({ summary: result.importSummary });
    } catch (cause) {
      setFeedback({ error: cause instanceof Error ? cause.message : t.text(locale, "historyFailed") });
    } finally {
      setSubmitting(false);
    }
  }

  function handleExport() {
    if (!history) return;
    let exported;
    try {
      exported = exportGachaHistory(history);
    } catch (cause) {
      if (!(cause instanceof ArkGachaPoolConflict)) throw cause;
      setExportConflict(true);
      return;
    }
    const url = URL.createObjectURL(new Blob([exported.content], { type: exported.mimeType }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = exported.filename;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return <>
    <SetupActionButton type="button" variant="outline" className={className} data-gacha-action="import"
      aria-label={t.text(locale, "importData")} title={t.text(locale, "importData")}
      disabled={disabled || !uid} onClick={() => resetDialog(true)}>
      <Upload /><span className={styles.actionLabel}>{t.text(locale, "importData")}</span>
    </SetupActionButton>
    <SetupActionButton type="button" variant="outline" className={className} data-gacha-action="export"
      aria-label={t.text(locale, "exportData")} title={t.text(locale, history ? "exportData" : "noDataToExport")}
      disabled={disabled || !history} onClick={handleExport}>
      <Download /><span className={styles.actionLabel}>{t.text(locale, "exportData")}</span>
    </SetupActionButton>

    <Dialog open={exportConflict} onOpenChange={setExportConflict}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t.text(locale, "exportData")}</DialogTitle>
          <DialogDescription>{t.text(locale, "exportPoolConflict")}</DialogDescription>
        </DialogHeader>
      </DialogContent>
    </Dialog>

    <Dialog open={open} onOpenChange={resetDialog}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-[min(640px,calc(100vw-2rem))]" data-gacha-transfer-dialog>
        <DialogHeader>
          <DialogTitle>{t.text(locale, "importTitle")}</DialogTitle>
          <DialogDescription>{t.text(locale, "importDescription")}</DialogDescription>
        </DialogHeader>

        <DialogBody className="min-h-0 grid-cols-1 space-y-4 overflow-y-auto">
          <div className="flex gap-2 border-b border-border pb-2" role="tablist">
            {(["import", "arkgacha"] as const).map((next) => (
              <SetupActionButton key={next} type="button" role="tab" aria-selected={tab === next}
                variant={tab === next ? "default" : "ghost"} className="!min-w-0 flex-1 max-sm:px-1.5"
                onClick={() => { if (next !== tab) { if (tab === "arkgacha") stopSync(); setTab(next); setFeedback(null); } }}>
                {next === "import" ? <Upload /> : <RefreshCw />}
                {t.text(locale, next === "import" ? "importTab" : "arkGachaTab")}
              </SetupActionButton>
            ))}
          </div>

          {tab === "import" ? (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">{t.text(locale, "cloudStorageNotice")}</p>
              <div className="flex flex-wrap items-center gap-2">
                <input ref={fileInputRef} type="file" accept=".json,application/json" className="hidden"
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (!file) return;
                    setFeedback(null);
                    setFileName(file.name);
                    setRawText(await file.text());
                  }} />
                <SetupActionButton type="button" variant="outline" className="!min-w-0" disabled={submitting}
                  onClick={() => fileInputRef.current?.click()}>
                  <FileUp />{t.text(locale, "selectJsonFile")}
                </SetupActionButton>
                {fileName && <span className="truncate text-xs text-muted-foreground">{fileName}</span>}
              </div>

              <textarea value={rawText} rows={6} placeholder={t.text(locale, "pasteJsonPlaceholder")}
                onChange={(e) => { setRawText(e.target.value); setFeedback(null); }}
                className="w-full resize-y border border-border bg-background p-2.5 font-mono text-xs leading-5 text-foreground focus:outline-none focus:ring-2 focus:ring-ring" />

              {parsedInput?.error && (
                <p role="alert" className="border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800">{parsedInput.error}</p>
              )}

              {preview && (
                <div className="space-y-1.5 border border-border bg-muted/40 p-3 text-xs">
                  <div className="font-medium text-foreground">{t.text(locale, "importPreviewTitle")}</div>
                  <div className="text-muted-foreground">{t.text(locale, "detectedFormatLabel")}：{t.text(locale, FORMAT_KEYS[preview.format])}</div>
                  <div className="text-muted-foreground">
                    {t.text(locale, "previewRecordCount", { count: preview.recordCount })}{dateSpan ? `（${dateSpan}）` : ""}
                  </div>
                  {preview.sourceUid ? (
                    uidMismatch
                      ? <p role="alert" className="font-medium text-destructive">{t.text(locale, "previewUidMismatch", { fileUid: preview.sourceUid, currentUid: uid })}</p>
                      : <div className="text-emerald-700 dark:text-emerald-400">{t.text(locale, "previewUidMatched", { uid: preview.sourceUid })}</div>
                  ) : (
                    <div className="text-amber-700 dark:text-amber-400">{t.text(locale, "previewUidMissing", { uid })}</div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">{t.text(locale, "arkGachaDescription", { uid })}</p>
              <fieldset className="space-y-2 text-sm" disabled={syncing || submitting || disabled}>
                <legend className="sr-only">{t.text(locale, "arkGachaCredential")}</legend>
                {(["manual", "skland"] as const).map((choice) => (
                  <label key={choice} className="flex items-start gap-2">
                    <input type="radio" name="arkgacha-credential" className="mt-1 accent-primary"
                      disabled={choice === "skland" && !canReuseSkland} checked={mode === choice}
                      onChange={() => { setMode(choice); setToken(""); setConsent(false); }} />
                    {t.text(locale, choice === "manual" ? "arkGachaManual" : "arkGachaSkland")}
                  </label>
                ))}
                {mode === "manual" && <label className="block space-y-1">
                  <span>{t.text(locale, "arkGachaToken")}</span>
                  <input type="password" autoComplete="off" value={token}
                    onChange={(e) => { setToken(e.target.value); setConsent(false); }}
                    className="block w-full border border-border bg-background p-2" />
                </label>}
                {mode && <label className="flex items-start gap-2">
                  <input type="checkbox" className="mt-1 accent-primary" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
                  {t.text(locale, "arkGachaConsent")}
                </label>}
              </fieldset>
              {syncing && <p role="status" className="text-xs text-muted-foreground">
                {position === undefined ? t.text(locale, "arkGachaPending") : t.text(locale, "arkGachaQueue", { position })}
              </p>}
            </div>
          )}

          {feedback?.error && <p role="alert" className="border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800">{feedback.error}</p>}
          {feedback?.summary && (
            <div role="status" className="space-y-1 border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
              <div>{t.text(locale, "importSuccessSummary", { parsed: feedback.summary.parsedCount, added: feedback.summary.addedCount, skipped: feedback.summary.skippedDuplicateCount })}</div>
              {feedback.summary.discarded && <div className="text-amber-800">{t.text(locale, "importDiscarded")}</div>}
            </div>
          )}
          {feedback?.undone && <p role="status" className="text-sm">{t.text(locale, "undoImportSuccess")}</p>}

          {importBatches.length > 0 && <section className="space-y-2 border-t border-border pt-3">
            <h3 className="text-sm font-medium">{t.text(locale, "importBatches")}</h3>
            <ul className="divide-y divide-border">
              {importBatches.map((batch) => {
                const label = t.text(locale, "importBatchLabel", { date: new Date(batch.importedAt).toLocaleString(locale), count: batch.recordCount });
                return <li key={batch.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs" data-gacha-import-batch>
                  <span>{label}</span>
                  <SetupActionButton type="button" variant="outline" className="!min-w-0" disabled={submitting || disabled}
                    aria-label={t.text(locale, "undoImportBatch", { batch: label })}
                    onClick={() => void submit({ action: "undo-import", batchId: batch.id })}>
                    <Undo2 />{t.text(locale, "undoImport")}
                  </SetupActionButton>
                </li>;
              })}
            </ul>
          </section>}
        </DialogBody>

        <DialogFooter className="flex-wrap">
          {tab === "import" ? (
            <SetupActionButton type="button" className="!min-w-0 flex-1"
              disabled={!parsedInput?.payload || uidMismatch || submitting || disabled}
              onClick={() => parsedInput?.payload && !uidMismatch && !submitting && !disabled && void submit({ action: "import", payload: parsedInput.payload })}>
              {submitting ? <LoaderCircle className="animate-spin" /> : <Upload />}
              {t.text(locale, submitting ? "importingData" : "confirmImport")}
            </SetupActionButton>
          ) : (
            <SetupActionButton type="button" variant={syncing ? "outline" : "default"} className="!min-w-0 flex-1"
              disabled={!syncing && (!canSync || submitting || disabled)}
              onClick={() => syncing ? stopSync() : void syncArkGacha()}>
              {syncing ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
              {t.text(locale, syncing ? "arkGachaStop" : "arkGachaStart")}
            </SetupActionButton>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
