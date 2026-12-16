"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, Check, Copy, Download, FileUp, LoaderCircle, RefreshCw, Undo2, Upload } from "lucide-react";
import { useLocale } from "use-intl";
import { createLocalizer } from "@riic/arknights-domain/i18n/localize";
import type { GachaHistory } from "@riic/arknights-domain/gacha-history";
import {
  exportGachaHistory,
  inspectGachaTransferPreview,
  type DetectedGachaFormat,
  type GachaExportFormat,
  type GachaTransferPreview,
} from "@riic/arknights-domain/gacha-transfer";
import type { AppLocale } from "@riic/contracts/locale";
import type Messages from "../../../messages/zh-CN/AK_Raw_components_pages_GachaHistoryPage.json";
import { SetupActionButton } from "@/components/setup/SetupActionButton";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import styles from "./GachaHistoryPage.module.css";

const transferText = createLocalizer<typeof Messages>("AK_Raw_components_pages_GachaHistoryPage");

type ImportSummary = {
  detectedFormat: DetectedGachaFormat;
  parsedCount: number;
  addedCount: number;
  skippedDuplicateCount: number;
  upgradedCount: number;
  warnings: string[];
  discarded: boolean;
};

type ImportBatch = { id: string; importedAt: string; recordCount: number };

export type GachaArchive = GachaHistory & { importSummary?: ImportSummary; importBatches: ImportBatch[] };
export type GachaTransferAction = { action: "import"; payload: unknown } | { action: "undo-import"; batchId: string };
export type ArkGachaCredentials = { mode: "manual"; token: string } | { mode: "skland" };

function formatLabel(format: DetectedGachaFormat, locale: AppLocale): string {
  switch (format) {
    case "riic-web": return transferText.text(locale, "formatRiicWeb");
    case "heybox": return transferText.text(locale, "formatHeybox");
    case "arkgacha": return transferText.text(locale, "formatArkgacha");
    case "hypergryph-raw": return transferText.text(locale, "formatHypergryphRaw");
  }
}

function formatDateSpan(earliest: number | null, latest: number | null): string | null {
  if (earliest === null || latest === null) return null;
  const fmt = (ms: number) => new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(ms).replaceAll("/", ".");
  return `${fmt(earliest)} – ${fmt(latest)}`;
}

export function GachaDataTransferButton({
  uid,
  canReuseSkland,
  history,
  importBatches,
  className,
  disabled = false,
  onMutate,
  onSyncArkGacha,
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
  const [tab, setTab] = useState<"import" | "export" | "arkgacha">("import");
  const [mode, setMode] = useState<ArkGachaCredentials["mode"] | null>(null);
  const [token, setToken] = useState("");
  const [consent, setConsent] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [position, setPosition] = useState<number>();
  const syncController = useRef<AbortController | null>(null);
  useEffect(() => () => syncController.current?.abort(), []);
  const [rawText, setRawText] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [importSummary, setImportSummary] = useState<ImportSummary | null>(null);
  const [exportFormat, setExportFormat] = useState<GachaExportFormat>("riic-web");
  const [undoSucceeded, setUndoSucceeded] = useState(false);
  const [copied, setCopied] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const parsedInput = useMemo((): { payload: unknown; preview: GachaTransferPreview; error: null } | { payload: null; preview: null; error: string } | null => {
    const trimmed = rawText.trim();
    if (!trimmed) return null;
    try {
      const payload = JSON.parse(trimmed) as unknown;
      const preview = inspectGachaTransferPreview(payload);
      return { payload, preview, error: null };
    } catch (cause) {
      const message = cause instanceof SyntaxError
        ? transferText.text(locale, "importInvalidJson")
        : cause instanceof Error ? cause.message : transferText.text(locale, "importInvalidJson");
      return { payload: null, preview: null, error: message };
    }
  }, [rawText, locale]);

  const uidMismatch = Boolean(parsedInput?.preview?.sourceUid && parsedInput.preview.sourceUid !== uid);
  const canSync = consent && (mode === "manual" ? Boolean(token.trim()) : mode === "skland" && canReuseSkland);

  function stopSync() {
    syncController.current?.abort();
    setToken("");
    setConsent(false);
    setPosition(undefined);
  }

  function changeTab(nextTab: typeof tab) {
    if (nextTab === tab) return;
    if (tab === "arkgacha") stopSync();
    setTab(nextTab);
    setSubmitError(null);
    setCopied(false);
  }

  function resetDialogState(nextOpen: boolean) {
    setOpen(nextOpen);
    if (!nextOpen) {
      stopSync();
      setMode(null);
      setSubmitError(null);
      setImportSummary(null);
      setUndoSucceeded(false);
      setCopied(false);
    }
  }

  async function syncArkGacha() {
    if (!canSync || !mode || disabled || submitting || syncController.current) return;
    const controller = new AbortController();
    syncController.current = controller;
    setSyncing(true);
    setSubmitError(null);
    setImportSummary(null);
    setUndoSucceeded(false);
    setToken("");
    setConsent(false);
    try {
      const result = await onSyncArkGacha(mode === "manual" ? { mode, token: token.trim() } : { mode }, controller.signal, setPosition);
      if (!controller.signal.aborted && result?.importSummary) setImportSummary(result.importSummary);
    } catch (cause) {
      if (!controller.signal.aborted) setSubmitError(cause instanceof Error ? cause.message : transferText.text(locale, "arkGachaFailed"));
    } finally {
      syncController.current = null;
      setSyncing(false);
      setPosition(undefined);
    }
  }

  async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setSubmitError(null);
    setImportSummary(null);
    setFileName(file.name);
    const text = await file.text();
    setRawText(text);
  }

  async function submitImport() {
    if (!parsedInput?.payload || uidMismatch || submitting || disabled) return;
    await submit({ action: "import", payload: parsedInput.payload });
  }

  async function submit(action: GachaTransferAction) {
    setSubmitting(true);
    setSubmitError(null);
    setImportSummary(null);
    setUndoSucceeded(false);
    try {
      const result = await onMutate(action);
      if (result === undefined) return;
      if (action.action === "undo-import") setUndoSucceeded(true);
      if (result?.importSummary) setImportSummary(result.importSummary);
    } catch (cause) {
      setSubmitError(cause instanceof Error ? cause.message : transferText.text(locale, "historyFailed"));
    } finally {
      setSubmitting(false);
    }
  }

  function handleDownload() {
    if (!history) return;
    const exported = exportGachaHistory(history, exportFormat);
    const blob = new Blob([exported.content], { type: exported.mimeType });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = exported.filename;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function handleCopy() {
    if (!history) return;
    const exported = exportGachaHistory(history, exportFormat);
    await navigator.clipboard.writeText(exported.content);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  }

  const dateSpan = parsedInput?.preview
    ? formatDateSpan(parsedInput.preview.earliestTimestamp, parsedInput.preview.latestTimestamp)
    : null;

  return <>
    <SetupActionButton
      type="button"
      variant="outline"
      className={className}
      data-gacha-action="import-export"
      aria-label={transferText.text(locale, "importExportData")}
      title={transferText.text(locale, "importExportData")}
      disabled={disabled || !uid}
      onClick={() => resetDialogState(true)}
    >
      <ArrowLeftRight />
      <span className={styles.actionLabel}>{transferText.text(locale, "importExportData")}</span>
    </SetupActionButton>

    <Dialog open={open} onOpenChange={resetDialogState}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-[min(640px,calc(100vw-2rem))]" data-gacha-transfer-dialog>
        <DialogHeader>
          <DialogTitle>{transferText.text(locale, "importExportTitle")}</DialogTitle>
          <DialogDescription>{transferText.text(locale, "importExportDescription")}</DialogDescription>
        </DialogHeader>

        <DialogBody className="min-h-0 space-y-4 overflow-y-auto">
          <div className="flex gap-2 border-b border-border pb-2" role="tablist">
            <SetupActionButton
              type="button"
              role="tab"
              aria-selected={tab === "import"}
              variant={tab === "import" ? "default" : "ghost"}
              className="!min-w-0 flex-1"
              onClick={() => changeTab("import")}
            >
              <Upload />{transferText.text(locale, "importTab")}
            </SetupActionButton>
            <SetupActionButton
              type="button"
              role="tab"
              aria-selected={tab === "export"}
              variant={tab === "export" ? "default" : "ghost"}
              className="!min-w-0 flex-1"
              onClick={() => changeTab("export")}
            >
              <Download />{transferText.text(locale, "exportTab")}
            </SetupActionButton>
            <SetupActionButton
              type="button"
              role="tab"
              aria-selected={tab === "arkgacha"}
              variant={tab === "arkgacha" ? "default" : "ghost"}
              className="!min-w-0 flex-1"
              onClick={() => changeTab("arkgacha")}
            >
              <RefreshCw />ArkGacha
            </SetupActionButton>
          </div>

          {tab === "import" ? (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">{transferText.text(locale, "cloudStorageNotice")}</p>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={(event) => void handleFileChange(event)}
                />
                <SetupActionButton
                  type="button"
                  variant="outline"
                  className="!min-w-0"
                  disabled={submitting}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <FileUp />{transferText.text(locale, "selectJsonFile")}
                </SetupActionButton>
                {fileName && <span className="truncate text-xs text-muted-foreground">{fileName}</span>}
              </div>

              <textarea
                value={rawText}
                onChange={(event) => {
                  setRawText(event.target.value);
                  setSubmitError(null);
                  setImportSummary(null);
                }}
                rows={6}
                placeholder={transferText.text(locale, "pasteJsonPlaceholder")}
                className="w-full resize-y border border-border bg-background p-2.5 font-mono text-xs leading-5 text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              />

              {parsedInput?.error && (
                <p role="alert" className="border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800">
                  {parsedInput.error}
                </p>
              )}

              {parsedInput?.preview && (
                <div className="space-y-1.5 border border-border bg-muted/40 p-3 text-xs">
                  <div className="font-medium text-foreground">{transferText.text(locale, "importPreviewTitle")}</div>
                  <div className="text-muted-foreground">
                    {transferText.text(locale, "detectedFormatLabel")}：{formatLabel(parsedInput.preview.format, locale)}
                  </div>
                  <div className="text-muted-foreground">
                    {transferText.text(locale, "previewRecordCount", { count: parsedInput.preview.recordCount })}
                    {dateSpan ? `（${dateSpan}）` : ""}
                  </div>
                  {parsedInput.preview.sourceUid ? (
                    uidMismatch ? (
                      <p role="alert" className="font-medium text-destructive">
                        {transferText.text(locale, "previewUidMismatch", {
                          fileUid: parsedInput.preview.sourceUid,
                          currentUid: uid,
                        })}
                      </p>
                    ) : (
                      <div className="text-emerald-700 dark:text-emerald-400">
                        {transferText.text(locale, "previewUidMatched", { uid: parsedInput.preview.sourceUid })}
                      </div>
                    )
                  ) : (
                    <div className="text-amber-700 dark:text-amber-400">
                      {transferText.text(locale, "previewUidMissing", { uid })}
                    </div>
                  )}
                </div>
              )}

            </div>
          ) : tab === "arkgacha" ? (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">{transferText.text(locale, "arkGachaDescription", { uid })}</p>
              <fieldset className="space-y-2 text-sm" disabled={syncing || submitting || disabled}>
                <legend className="sr-only">{transferText.text(locale, "arkGachaCredential")}</legend>
                {(["manual", "skland"] as const).map((choice) => (
                  <label key={choice} className="flex items-start gap-2">
                    <input
                      type="radio"
                      name="arkgacha-credential"
                      className="mt-1 accent-primary"
                      disabled={choice === "skland" && !canReuseSkland}
                      checked={mode === choice}
                      onChange={() => { setMode(choice); setToken(""); setConsent(false); }}
                    />
                    {transferText.text(locale, choice === "manual" ? "arkGachaManual" : "arkGachaSkland")}
                  </label>
                ))}
                {mode === "manual" && <label className="block space-y-1">
                  <span>{transferText.text(locale, "arkGachaToken")}</span>
                  <input
                    type="password"
                    autoComplete="off"
                    value={token}
                    onChange={(event) => { setToken(event.target.value); setConsent(false); }}
                    className="block w-full border border-border bg-background p-2"
                  />
                </label>}
                {mode && <label className="flex items-start gap-2">
                  <input type="checkbox" className="mt-1 accent-primary" checked={consent} onChange={(event) => setConsent(event.target.checked)} />
                  {transferText.text(locale, "arkGachaConsent")}
                </label>}
              </fieldset>
              {syncing && <p role="status" className="text-xs text-muted-foreground">
                {position === undefined ? transferText.text(locale, "arkGachaPending") : transferText.text(locale, "arkGachaQueue", { position })}
              </p>}
            </div>
          ) : null}
          {tab !== "export" && <>
              {submitError && (
                <p role="alert" className="border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800">
                  {submitError}
                </p>
              )}

              {importSummary && (
                <div role="status" className="space-y-1 border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
                  <div>
                    {transferText.text(locale, "importSuccessSummary", {
                      parsed: importSummary.parsedCount,
                      added: importSummary.addedCount,
                      skipped: importSummary.skippedDuplicateCount,
                    })}
                  </div>
                  {importSummary.discarded && <div className="text-amber-800">{transferText.text(locale, "importDiscarded")}</div>}
                </div>
              )}
              {undoSucceeded && <p role="status" className="text-sm">{transferText.text(locale, "undoImportSuccess")}</p>}
              {importBatches.length > 0 && <section className="space-y-2 border-t border-border pt-3">
                <h3 className="text-sm font-medium">{transferText.text(locale, "importBatches")}</h3>
                <ul className="divide-y divide-border">
                  {importBatches.map((batch) => {
                    const date = new Date(batch.importedAt).toLocaleString(locale);
                    const label = transferText.text(locale, "importBatchLabel", { date, count: batch.recordCount });
                    return <li key={batch.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs" data-gacha-import-batch>
                      <span>{label}</span>
                      <SetupActionButton
                        type="button"
                        variant="outline"
                        className="!min-w-0"
                        disabled={submitting || disabled}
                        aria-label={transferText.text(locale, "undoImportBatch", { batch: label })}
                        onClick={() => void submit({ action: "undo-import", batchId: batch.id })}
                      ><Undo2 />{transferText.text(locale, "undoImport")}</SetupActionButton>
                    </li>;
                  })}
                </ul>
              </section>}
          </>}
          {tab === "export" && (
            <div className="space-y-3">
              {!history ? (
                <p className="border border-border bg-muted/30 p-4 text-center text-sm text-muted-foreground">
                  {transferText.text(locale, "noDataToExport")}
                </p>
              ) : (
                <div className="space-y-2">
                  {(["riic-web", "heybox-compatible"] as const).map((fmt) => {
                    const selected = exportFormat === fmt;
                    return (
                      <label
                        key={fmt}
                        className={`flex cursor-pointer items-start gap-2.5 border p-3 text-sm transition-colors ${selected ? "border-primary bg-primary/5" : "border-border hover:bg-muted/30"}`}
                      >
                        <input
                          type="radio"
                          name="gacha-export-format"
                          className="mt-1 accent-primary"
                          checked={selected}
                          onChange={() => { setExportFormat(fmt); setCopied(false); }}
                        />
                        <span className="space-y-0.5">
                          <span className="block font-medium text-foreground">
                            {transferText.text(locale, fmt === "heybox-compatible" ? "exportFormatHeybox" : "exportFormatRiic")}
                          </span>
                          <span className="block text-xs text-muted-foreground">
                            {transferText.text(locale, fmt === "heybox-compatible" ? "exportFormatHeyboxDesc" : "exportFormatRiicDesc")}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </DialogBody>

        <DialogFooter className="flex-wrap">
          {tab === "import" ? (
            <SetupActionButton
              type="button"
              className="!min-w-0 flex-1"
              disabled={!parsedInput?.payload || uidMismatch || submitting || disabled}
              onClick={() => void submitImport()}
            >
              {submitting ? <LoaderCircle className="animate-spin" /> : <Upload />}
              {submitting ? transferText.text(locale, "importingData") : transferText.text(locale, "confirmImport")}
            </SetupActionButton>
          ) : tab === "arkgacha" ? (
            <SetupActionButton
              type="button"
              variant={syncing ? "outline" : "default"}
              className="!min-w-0 flex-1"
              disabled={!syncing && (!canSync || submitting || disabled)}
              onClick={() => syncing ? stopSync() : void syncArkGacha()}
            >
              {syncing ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
              {transferText.text(locale, syncing ? "arkGachaStop" : "arkGachaStart")}
            </SetupActionButton>
          ) : (
            <>
              <SetupActionButton
                type="button"
                variant="outline"
                className="!min-w-0 flex-1"
                disabled={!history}
                onClick={() => void handleCopy()}
              >
                {copied ? <Check /> : <Copy />}
                {copied ? transferText.text(locale, "copiedJson") : transferText.text(locale, "copyJson")}
              </SetupActionButton>
              <SetupActionButton
                type="button"
                className="!min-w-0 flex-1"
                disabled={!history}
                onClick={handleDownload}
              >
                <Download />{transferText.text(locale, "downloadJson")}
              </SetupActionButton>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
