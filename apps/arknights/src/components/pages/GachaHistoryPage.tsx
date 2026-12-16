"use client";
import { useLocale as useRawLocale } from "use-intl";
import { createLocalizer as createRawLocalizer, richValue } from "@riic/arknights-domain/i18n/localize";
import type RawMessages from "../../../messages/zh-CN/AK_Raw_components_pages_GachaHistoryPage.json";
const rawText = createRawLocalizer<typeof RawMessages>("AK_Raw_components_pages_GachaHistoryPage");


import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import { ChevronUp, RefreshCw, Star, Trash2 } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { SetupActionButton } from "@/components/setup/SetupActionButton";
import { SklandPlayerIdentity, type SklandPlayerIdentityData } from "@/components/skland/SklandPlayerIdentity";
import { StatusCenterHeader } from "@/components/pages/StatusCenterShell";
import { RemoteAvatar } from "@/components/ui/remote-avatar";
import { operatorPortraitFor } from "@/operatorPortraits";
import { SummaryMetric } from "@/components/ui/summary-metric";
import { PRODUCT_ICON_URLS } from "@/product-assets";
import { groupGachaPools, groupGachaSixStarIntervals, visibleGachaIntervalKeys, type GachaRecord, type GachaSixStarInterval } from "@riic/arknights-domain/gacha-history";
import { workbenchPageAccent } from "@/workbench-accent";
import styles from "./GachaHistoryPage.module.css";
import titleManifest from "@/generated/gacha-titles.json";
import { analyzeGachaHistory } from "@/gacha-analytics";
import { GachaAnalysisOverview, GachaAnalysisRules, GachaRating } from "./GachaStatistics";
import { GachaScreenshotButton } from "./GachaScreenshotButton";
import { GachaDataTransferButtons, type ArkGachaCredentials, type GachaArchive, type GachaTransferAction } from "./GachaDataTransferButton";

import { useGameCatalog } from "@/i18n/game-data-client";
import { localizedOperatorName } from "@/i18n/game-data";
class GachaApiError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

type ApiResult<T> = { success: true; data: T } | { success: false; error: { message: string; code?: string } };

async function api<T>(url: string, init: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, cache: "no-store" });
  const result = await response.json() as ApiResult<T>;
  if (!result.success) throw new GachaApiError(result.error.message, result.error.code);
  return result.data;
}

const gachaToolbarActionClassName = `${styles.toolbarAction} !min-w-0 max-w-full max-md:px-3`;

const poolTitleAssets = titleManifest.titles as Record<string, { accent?: string | null }>;

function PoolStatValue({ label, value, mobileDigits }: { label: string; value: number; mobileDigits: number }) {
  const gradientId = useId();
  const mobileText = useRef<SVGTextElement>(null);
  const [fontMetrics, setFontMetrics] = useState({ advance: .8, ascent: .8, descent: .04 });
  const [mobileLabelShift, setMobileLabelShift] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void document.fonts.ready.then(() => {
      if (cancelled || !mobileText.current) return;
      const font = getComputedStyle(mobileText.current);
      const context = document.createElement("canvas").getContext("2d");
      if (!context) return;
      context.font = `${font.fontStyle} ${font.fontWeight} 100px ${font.fontFamily}`;
      const digits = [..."0123456789"].map((digit) => context.measureText(digit));
      setFontMetrics({
        advance: Math.max(...digits.map((digit) => Math.max(digit.width, digit.actualBoundingBoxRight))) / 100,
        ascent: Math.max(...digits.map((digit) => digit.actualBoundingBoxAscent)) / 100,
        descent: Math.max(...digits.map((digit) => digit.actualBoundingBoxDescent)) / 100,
      });
    });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    const text = mobileText.current;
    const frame = text?.closest("dd");
    if (!text || !frame) return;
    const observer = new ResizeObserver(() => {
      const bounds = text.getBoundingClientRect();
      setMobileLabelShift(bounds.width > 0 ? Math.max(0, bounds.left - frame.getBoundingClientRect().left) : 0);
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, [fontMetrics, mobileDigits, value]);
  const mobileTextWidth = mobileDigits * (fontMetrics.advance + .01) + .05;
  return <><dt className="text-xs text-muted-foreground" style={{ "--gacha-label-shift": `${mobileLabelShift}px` } as CSSProperties}>{label}</dt>
  <dd className={`${styles.poolStatValue} font-number`} title={`${label}：${value}`} aria-label={String(value)}>
    <span aria-hidden="true">{value}</span>
    <svg className={styles.poolStatOutline} aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={gradientId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="var(--gacha-stat-highlight)" />
          <stop offset="45%" stopColor="currentColor" />
          <stop offset="100%" stopColor="var(--gacha-stat-shadow)" />
        </linearGradient>
      </defs>
      <text className={styles.poolStatDesktop} x="2.5%" y="0" textLength="95%" lengthAdjust="spacingAndGlyphs" dominantBaseline="text-before-edge" fill="none" stroke={`url(#${gradientId})`} strokeWidth="1" strokeLinejoin="round">{value}</text>
      <svg className={styles.poolStatMobile} viewBox={`0 ${-fontMetrics.ascent - .025} ${mobileTextWidth} ${fontMetrics.ascent + fontMetrics.descent + .05}`} preserveAspectRatio="none" width="100%" height="100%">
        <text ref={mobileText} x={mobileTextWidth - .025} y="0" textAnchor="end" style={{ fontSize: "1px", letterSpacing: ".01px" }} fill="none" stroke={`url(#${gradientId})`} strokeWidth="1" vectorEffect="non-scaling-stroke" strokeLinejoin="round">{value}</text>
      </svg>
    </svg>
  </dd></>;
}

function DrawPortrait({ record, large = false, offBanner = false }: { record: GachaRecord; large?: boolean; offBanner?: boolean }) {
  const rawLocale = useRawLocale();
  const gameCatalog = useGameCatalog();
  return <div className="relative" title={`${localizedOperatorName(record.charName, rawLocale, gameCatalog)} · ${record.stars}★${record.isNew ? " · NEW" : ""}`} data-gacha-record data-gacha-stars={record.stars}>
    <RemoteAvatar src={operatorPortraitFor(record.charName, record.charId)} alt={rawText.text(rawLocale, "avatar", { name: localizedOperatorName(record.charName, rawLocale, gameCatalog) })} pixelSize={large ? 40 : 28} loading="lazy" className={`${large ? "size-10 max-sm:size-7" : "size-7 max-sm:size-6"} rounded-[4px] bg-muted`} emptyFallback={<span aria-hidden="true" className="text-xs text-muted-foreground">{record.charName.slice(0, 1)}</span>} />
    {record.isNew && <span data-gacha-new className="absolute -left-1 -top-1 z-10 rounded-[2px] bg-yellow-400 px-0.5 text-[7px] font-bold leading-[10px] text-black max-sm:-left-0.5 max-sm:-top-0.5 max-sm:px-px max-sm:text-[6px] max-sm:leading-[8px]">NEW</span>}
    {offBanner && <span data-gacha-off-banner aria-label={rawText.text(rawLocale, "6OperatorOutsideThisBannerSRateUpPool")} className="absolute -right-1 -top-1 z-10 grid size-4 place-items-center rounded-[2px] bg-destructive text-[10px] font-semibold leading-none text-white">{rawText.text(rawLocale, "offBanner")}</span>}
  </div>;
}

function GachaDrawIntervals({ intervals, showFiveStars }: { intervals: GachaSixStarInterval[]; showFiveStars: boolean }) {
  const rawLocale = useRawLocale();
  const gameCatalog = useGameCatalog();
  const container = useRef<HTMLDivElement>(null);
  const [links, setLinks] = useState<Array<{ key: string; count: number; top: number; height: number }>>([]);
  const hasMulti = intervals.some((interval) => interval.multiSixStarBatchKey !== null);
  useEffect(() => {
    const root = container.current;
    if (!root) return;
    const measure = () => {
      const bounds = root.getBoundingClientRect();
      const bars = new Map([...root.querySelectorAll<HTMLElement>("[data-gacha-interval-key]")].map((node) => [node.dataset.gachaIntervalKey, node.getBoundingClientRect()]));
      const groups = new Map<string, GachaSixStarInterval[]>();
      for (const interval of intervals) {
        if (!interval.multiSixStarBatchKey) continue;
        const batch = groups.get(interval.multiSixStarBatchKey) ?? [];
        batch.push(interval);
        groups.set(interval.multiSixStarBatchKey, batch);
      }
      const next = [...groups].flatMap(([key, batch]) => {
        if (batch.length < 2 || batch.length !== batch[0].multiSixStarCount) return [];
        const first = bars.get(batch[0].key);
        const last = bars.get(batch[batch.length - 1].key);
        if (!first || !last) return [];
        const top = first.top - bounds.top;
        return [{ key, count: batch.length, top, height: last.bottom - bounds.top - top }];
      });
      setLinks((current) => JSON.stringify(current) === JSON.stringify(next) ? current : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    for (const row of root.querySelectorAll<HTMLElement>("[data-gacha-interval]")) observer.observe(row);
    return () => observer.disconnect();
  }, [intervals, showFiveStars]);
  return <div ref={container} className={styles.poolRecords} data-multi-six={hasMulti || undefined} role="list" aria-label={rawText.text(rawLocale, "segmentsEndingInA6PullNewestFirst")}>
    {intervals.map((interval) => {
      if (!interval.sixStar) return null;
      const color = interval.drawCount <= 30 ? workbenchPageAccent("gacha") : interval.drawCount <= 60 ? workbenchPageAccent("calculator") : "var(--destructive)";
      return <div key={interval.key} data-gacha-interval role="listitem" aria-label={rawText.text(rawLocale, "interval", { name: localizedOperatorName(interval.sixStar.charName, rawLocale, gameCatalog), count: interval.drawCount })} className="grid grid-cols-[40px_minmax(0,1fr)] items-start gap-x-3 gap-y-2 py-4 max-sm:grid-cols-[28px_minmax(0,1fr)] max-sm:gap-x-2 max-sm:gap-y-1 max-sm:py-1.5">
      <div className={showFiveStars && interval.lowerStars.length > 0 ? "row-span-2" : undefined}>
        <DrawPortrait record={interval.sixStar} large offBanner={interval.offBanner} />
      </div>
      <div className={`${styles.drawBar} relative flex h-10 min-w-0 items-center overflow-hidden max-sm:h-7`} style={{ "--gacha-accent": color, "--gacha-saturation": interval.drawCount <= 60 ? 2.3 : 1.45 } as CSSProperties} data-gacha-draw-bar data-gacha-interval-key={interval.key}>
        <div aria-hidden="true" className={`${styles.drawFill} absolute inset-y-0 left-0`} style={{ width: `${Math.min(100, interval.drawCount / 80 * 100)}%`, minWidth: "min(100%, calc(5rem + var(--gacha-bar-cut)))", backgroundColor: "var(--gacha-bar-fill)" } as CSSProperties} />
        <span className="relative z-10 flex items-baseline gap-2 whitespace-nowrap px-3 max-sm:gap-1.5 max-sm:px-2" style={{ color: "var(--gacha-bar-foreground, var(--foreground))" }}><strong className="font-number text-xl font-semibold leading-none tabular-nums max-sm:text-lg">{interval.drawCount}</strong><span className="text-xs font-medium opacity-75">{rawText.text(rawLocale, "pulls")}</span></span>
      </div>
      {showFiveStars && interval.lowerStars.length > 0 && <div className="col-start-2 flex min-w-0 flex-wrap gap-1.5" role="list" aria-label={rawText.text(rawLocale, "5OperatorsInThisSegment")}>
        {interval.lowerStars.map((record) => <div key={record.id} role="listitem" aria-label={rawText.text(rawLocale, "stars", { name: localizedOperatorName(record.charName, rawLocale, gameCatalog), stars: record.stars })}><DrawPortrait record={record} /></div>)}
      </div>}
    </div>; })}
    {links.map((link) => <div key={link.key} className={styles.multiSixLink} data-gacha-multi-six style={{ top: link.top, height: link.height }}>
      <span className={styles.multiSixLabel}>{rawText.text(rawLocale, "sixStarsInATenPull", { count: link.count })}</span>
    </div>)}
  </div>;
}

export default function GachaHistoryPage({ uid, accountId, player, syncedAt = null, onCopyUid, identityError, onRetryIdentity }: {
  uid: string; accountId?: string; player?: SklandPlayerIdentityData; syncedAt?: number | null;
  onCopyUid?: (uid: string) => void; identityError?: string | null; onRetryIdentity?: () => void;
}) {
  const rawLocale = useRawLocale();
  const gameCatalog = useGameCatalog();
  const selectedUid = uid;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string } | { key: "cloudFailed" | "historyFailed" | "deleteFailed" } | null>(null);
  const [sklandSignInRequired, setSklandSignInRequired] = useState(false);
  const [archive, setArchive] = useState<GachaArchive | null>(null);
  const selectedArchive = archive?.uid === selectedUid ? archive : null;
  const history = selectedArchive?.records.length ? selectedArchive : null;
  const [loading, setLoading] = useState(Boolean(selectedUid));
  const historyRequest = useRef(0);
  const mutationPending = useRef(false);
  const [visibleCount, setVisibleCount] = useState(10);
  const [showFiveStars, setShowFiveStars] = useState(true);
  const [toolbarExpanded, setToolbarExpanded] = useState(false);
  const toolbarActionsId = useId();
  const historyUrl = `/api/gacha/history?${new URLSearchParams({ uid: selectedUid })}`;

  useEffect(() => {
    if (!selectedUid) return;
    const sequence = ++historyRequest.current;
    const controller = new AbortController();
    void api<GachaArchive | null>(historyUrl, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted && sequence === historyRequest.current) setArchive(result);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted && sequence === historyRequest.current) {
          setError(cause instanceof GachaApiError ? { message: cause.message } : { key: "cloudFailed" });
        }
      })
      .finally(() => {
        if (!controller.signal.aborted && sequence === historyRequest.current) setLoading(false);
      });
    return () => controller.abort();
  }, [historyUrl, selectedUid]);

  async function mutate(action: GachaTransferAction | { action: "refresh" } | { action: "delete" }) {
    if (mutationPending.current) return undefined;
    mutationPending.current = true;
    const sequence = ++historyRequest.current;
    setBusy(true);
    setError(null);
    setSklandSignInRequired(false);
    try {
      if (action.action === "delete") {
        await api(historyUrl, {
          method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirmUid: selectedUid }),
        });
        if (sequence === historyRequest.current) setArchive(null);
        return null;
      }
      const next = await api<GachaArchive | null>(historyUrl, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...action, accountId }),
      });
      if (sequence === historyRequest.current) setArchive(next);
      return next;
    } finally {
      mutationPending.current = false;
      setBusy(false);
      if (sequence === historyRequest.current) setLoading(false);
    }
  }

  async function refresh() {
    try {
      await mutate({ action: "refresh" });
    } catch (cause) {
      if (cause instanceof GachaApiError && cause.code === "AIC-AUTH-2008") {
        setSklandSignInRequired(true);
      } else {
        setError(cause instanceof GachaApiError ? { message: cause.message } : { key: "historyFailed" });
      }
    }
  }

  async function syncArkGacha(
    credentials: ArkGachaCredentials,
    signal: AbortSignal,
    onPosition: (position?: number) => void,
  ): Promise<GachaArchive | undefined> {
    if (mutationPending.current || signal.aborted) return;
    mutationPending.current = true;
    const sequence = ++historyRequest.current;
    setBusy(true);
    setError(null);
    setSklandSignInRequired(false);
    try {
      const post = (body: object) => api<GachaArchive | { ticket: string; position?: number }>(historyUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, accountId }),
        signal,
      });
      let result = await post({ action: "arkgacha-start", ...credentials, consent: true });
      while ("ticket" in result && !signal.aborted) {
        onPosition(result.position);
        await new Promise<void>((resolve) => {
          const done = () => {
            window.clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = window.setTimeout(done, 2000);
          signal.addEventListener("abort", done, { once: true });
        });
        if (signal.aborted) return;
        result = await post({ action: "arkgacha-poll", ticket: result.ticket });
      }
      if (signal.aborted || "ticket" in result || sequence !== historyRequest.current) return;
      setArchive(result);
      return result;
    } catch (cause) {
      if (cause instanceof GachaApiError && cause.code === "AIC-AUTH-2008" && !signal.aborted) {
        setSklandSignInRequired(true);
      }
      if (cause instanceof GachaApiError) throw cause;
      throw new Error(rawText.text(rawLocale, "arkGachaFailed"), { cause });
    } finally {
      mutationPending.current = false;
      setBusy(false);
      if (sequence === historyRequest.current) setLoading(false);
    }
  }

  async function clearHistory() {
    if (!window.confirm(rawText.text(rawLocale, "deleteConfirm", { uid: selectedUid }))) return;
    try {
      await mutate({ action: "delete" });
    } catch (cause) {
      setError(cause instanceof GachaApiError ? { message: cause.message } : { key: "deleteFailed" });
    }
  }

  const pools = useMemo(() => groupGachaPools(history?.records ?? []), [history]);
  const mobileStatDigits = pools.reduce((digits, pool) => Math.max(digits, String(pool.records.length).length), 2);
  const analysis = useMemo(() => analyzeGachaHistory(history?.records ?? []), [history]);
  const recordStartedLabel = analysis.startedAt === null ? null : new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(analysis.startedAt).replaceAll("/", ".");
  const matchingPools = useMemo(() => pools.map((group) => ({
    ...group,
    intervals: groupGachaSixStarIntervals(group.records).map((interval) => ({
      ...interval,
      lowerStars: interval.lowerStars.filter((record) => record.stars >= 5),
    })).filter((interval) => interval.sixStar !== null),
  })), [pools]);
  const matchingCount = matchingPools.reduce((count, group) => count + group.intervals.length, 0);
  const visibleIds = visibleGachaIntervalKeys(matchingPools.flatMap((group) => group.intervals), visibleCount);
  const visiblePools = matchingPools.map((group) => ({
    ...group,
    intervals: group.intervals.filter((interval) => visibleIds.has(interval.key)),
  })).filter((group) => group.intervals.length > 0 || group.sixStars === 0);
  const sixStars = history?.records.filter((record) => record.stars === 6).length ?? 0;
  const fiveStars = history?.records.filter((record) => record.stars === 5).length ?? 0;
  const fourStars = history?.records.filter((record) => record.stars === 4).length ?? 0;
  const threeStars = history?.records.filter((record) => record.stars === 3).length ?? 0;

  return <section className={`${styles.page} flex w-full min-w-0 flex-col gap-3 bg-background pb-8 pt-3 text-foreground`} data-gacha-history>
    <StatusCenterHeader data-ui-number-font className="items-start gap-2 pb-3 lg:items-start [&_[data-status-center-actions]]:min-h-0 [&_[data-status-center-actions]]:content-start [&_[data-status-center-identity]]:min-h-0 [&_[data-status-center-identity]]:items-start [&_[data-skland-player-identity]]:items-start"
      identity={player && onCopyUid ? <SklandPlayerIdentity player={player} syncedAt={syncedAt} onCopyUid={onCopyUid}
        nameBadge={<GachaRating average={analysis.current.sixAverage} scope="current" currentDraws={loading || error ? undefined : analysis.current.draws} />}
        extraMetadata={recordStartedLabel && <span className="whitespace-nowrap" data-gacha-record-start>{rawText.rich(rawLocale, "recordsBegin", { part1: richValue((<time dateTime={new Date(analysis.startedAt!).toISOString()}>{recordStartedLabel}</time>)) })}</span>} /> : null}
      actions={
      <div className={`${styles.actionToolbar} ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5 max-lg:ml-0 max-lg:w-full max-lg:justify-start`} role="group" aria-label={rawText.text(rawLocale, "headhuntingRecordActions")} data-expanded={toolbarExpanded} data-html2canvas-ignore>
        <div id={toolbarActionsId} className={`${styles.toolbarActions} flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5 max-lg:w-full max-lg:justify-start`}>
        {selectedUid && <GachaDataTransferButtons key={JSON.stringify([selectedUid, accountId])} uid={selectedUid} canReuseSkland={Boolean(accountId)} history={history} importBatches={selectedArchive?.importBatches ?? []} className={gachaToolbarActionClassName} disabled={busy || loading} onMutate={mutate} onSyncArkGacha={syncArkGacha} />}
        {history && <SetupActionButton type="button" variant="outline" className={`${gachaToolbarActionClassName} ${styles.fiveStarToggle}`} data-gacha-action="five-stars" aria-label={rawText.text(rawLocale, "show5Operators")} aria-pressed={showFiveStars} title={rawText.text(rawLocale, "show5Operators")} onClick={() => setShowFiveStars(current => !current)}><Star /><span className={styles.actionLabel}>{rawText.text(rawLocale, "show5Operators")}</span></SetupActionButton>}
        {history && <GachaScreenshotButton className={gachaToolbarActionClassName} />}
        {history && <SetupActionButton type="button" variant="ghost" className={`${gachaToolbarActionClassName} text-muted-foreground hover:text-destructive`} data-gacha-action="delete" disabled={busy || loading} aria-label={rawText.text(rawLocale, "deleteCloudHeadhuntingHistory")} title={rawText.text(rawLocale, "deleteCloudHeadhuntingHistory")} onClick={() => void clearHistory()}><Trash2 /><span className={styles.actionLabel}>{rawText.text(rawLocale, "delete")}</span></SetupActionButton>}
        <SetupActionButton type="button" className={`${gachaToolbarActionClassName} max-lg:ml-auto`} aria-label={rawText.text(rawLocale, "refresh")} title={rawText.text(rawLocale, "refresh")} disabled={busy} onClick={() => void refresh()}><RefreshCw className={busy ? "animate-spin" : ""} /><span className={styles.actionLabel}>{rawText.text(rawLocale, "refresh")}</span></SetupActionButton>
        </div>
        <SetupActionButton type="button" variant="outline" className={`${gachaToolbarActionClassName} ${styles.toolbarToggle}`} aria-label={rawText.text(rawLocale, toolbarExpanded ? "collapseActions" : "expandActions")} title={rawText.text(rawLocale, toolbarExpanded ? "collapseActions" : "expandActions")} aria-expanded={toolbarExpanded} aria-controls={toolbarActionsId} onClick={() => setToolbarExpanded(current => !current)}>
          <ChevronUp /><span className={styles.actionLabel}>{rawText.text(rawLocale, toolbarExpanded ? "collapseActions" : "expandActions")}</span>
        </SetupActionButton>
      </div>
    } />
    {identityError && <p role="alert" className="text-sm text-muted-foreground">{rawText.rich(rawLocale, "accountDetailsCouldNotSync", { part1: richValue((identityError)), part2: richValue((<button type="button" className="underline underline-offset-4" onClick={onRetryIdentity}>{rawText.text(rawLocale, "syncAgain")}</button>)) })}</p>}
    {!history && <div className="space-y-2 border-y border-border py-12 text-center text-sm text-muted-foreground">
      <p>{rawText.text(rawLocale, loading ? "loadingCloudHistory" : "noSavedHeadhuntingRecordsSelectRefreshToLoadThem")}</p>
      <p>{rawText.text(rawLocale, "cloudStorageNotice")}</p>
    </div>}
    {sklandSignInRequired && <p role="alert" className="border border-border px-4 py-3 text-sm">
      {rawText.text(rawLocale, "sklandSignInRequired")} <Link to="/skland" className="underline underline-offset-4">{rawText.text(rawLocale, "goToSklandSignIn")}</Link>
    </p>}
    {error && <p role="alert" className="border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">{"message" in error ? error.message : rawText.text(rawLocale, error.key)}</p>}
    {history && <>
      <div className={styles.statistics} data-gacha-statistics>
      <section aria-label={rawText.text(rawLocale, "savedHeadhuntingStatistics")} data-gacha-summary className="overflow-hidden border border-[#313131]/18 bg-[#F3F1EA] text-[#313131] shadow-[0_12px_30px_rgba(35,38,39,0.10)]">
        <div className="grid grid-cols-6 sm:grid-cols-5">
          {[
            { id: "orundum", label: rawText.text(rawLocale, "orundumTotal"), value: (history.records.length * 600).toLocaleString(rawLocale) },
            { id: "career-score", label: rawText.text(rawLocale, "careerScore"), value: <GachaRating average={analysis.career.sixAverage} scope="career" /> },
            { id: "draws", label: rawText.text(rawLocale, "savedPulls"), value: history.records.length.toLocaleString(rawLocale) },
            { id: "six-stars", label: rawText.text(rawLocale, "sixStars"), value: sixStars.toLocaleString(rawLocale) },
            { id: "lower-stars", label: rawText.text(rawLocale, "lowerStars"), value: `${fiveStars} / ${fourStars} / ${threeStars}` },
          ].map((metric) => <div key={metric.id} data-gacha-summary-metric={metric.id} className={`${styles.summaryMetric} relative col-span-2 min-w-0 border-r border-[#313131]/10 last:border-r-0 sm:col-span-1 max-sm:[&:nth-child(-n+2)]:col-span-3 max-sm:[&:nth-child(2)]:border-r-0 max-sm:[&:nth-child(n+3)]:border-t`}>
            <SummaryMetric label={metric.label} value={metric.value} unit={metric.id === "orundum" ? rawText.text(rawLocale, "equivalent") : undefined} reserveIconSpace={metric.id === "orundum"} />
            {metric.id === "orundum" && <img src={PRODUCT_ICON_URLS.orundum} alt={rawText.text(rawLocale, "orundum")} width={24} height={24} className="pointer-events-none absolute right-1.5 top-1.5 size-6 object-contain opacity-75" />}
          </div>)}
        </div>
      </section>
      <GachaAnalysisOverview analysis={analysis} />
      </div>
      {history.warnings.map((warning) => <p key={warning} className="text-sm text-amber-700">{warning}</p>)}
      <div className="grid min-w-0 gap-3">
        {visiblePools.map((group) => <section key={group.key} className={`${styles.poolCard} infra-room-surface min-w-0 overflow-hidden`} aria-label={group.name} data-gacha-pool-card style={{ "--gacha-pool-accent": poolTitleAssets[group.records[0]?.poolId ?? ""]?.accent ?? "var(--infra-room-text-muted)" } as CSSProperties}>
          <header className={styles.poolHeader}>
            <div className={styles.poolIdentity}>
              <h4 className={`${styles.poolTitle} min-w-0 max-w-full break-words`}>{group.name}</h4>
              {(group.upSixStars.length > 0 || group.upFiveStars.length > 0) && <div className={styles.poolInfo} role="list" aria-label={rawText.text(rawLocale, "rateUpOperators")}>
                {[...new Set([...group.upSixStars, ...group.upFiveStars])].map((name) => <div key={name} role="listitem" aria-label={name} title={name}>
                  <RemoteAvatar src={operatorPortraitFor(name)} alt={rawText.text(rawLocale, "avatar", { name: localizedOperatorName(name, rawLocale, gameCatalog) })} pixelSize={24} loading="lazy" className="size-6 rounded-[3px] bg-muted" emptyFallback={<span aria-hidden="true" className="text-[10px] text-muted-foreground">{name.slice(0, 1)}</span>} />
                </div>)}
              </div>}
              <p className={styles.poolPeriod} aria-label={rawText.text(rawLocale, "bannerDates")} title={rawText.text(rawLocale, "beijingTimeUtc8")}>{group.period ?? rawText.text(rawLocale, "bannerDatesNotAvailableYet")}</p>
            </div>
              <dl className={styles.poolStats} aria-label={rawText.text(rawLocale, "bannerStatistics")}>
                <div className={styles.poolStat}><PoolStatValue label={rawText.text(rawLocale, "totalPulls")} value={group.records.length} mobileDigits={mobileStatDigits} /></div>
              </dl>
          </header>
          <GachaDrawIntervals intervals={group.intervals} showFiveStars={showFiveStars} />
        </section>)}
        {!pools.length && <p className="border-y border-border py-12 text-center text-sm text-muted-foreground">{rawText.text(rawLocale, "noHeadhuntingHistory")}</p>}
      </div>
      {matchingCount > visibleIds.size && <div className="text-center"><SetupActionButton type="button" variant="outline" className="!min-w-0 max-w-full" onClick={() => setVisibleCount((count) => count + 10)}>{rawText.text(rawLocale, "loadMore")}</SetupActionButton></div>}
      <p className="text-xs text-muted-foreground">{rawText.text(rawLocale, "rateUpOperatorsAreMatchedToGameDataBy")}</p>
      <p className="text-xs text-muted-foreground">{rawText.text(rawLocale, "segmentsEndWithA6PullAndAppearNewest")}</p>
      <GachaAnalysisRules analysis={analysis} />
    </>}
  </section>;
}
