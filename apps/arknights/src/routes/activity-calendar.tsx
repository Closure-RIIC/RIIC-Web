import { getOfficialCalendar } from "@/server/activity-calendar-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { ArrowLeft, CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import pools from "@riic/arknights-domain/generated/gacha-up.json" with { type: "json" };
import { OperatorSkillTooltip } from "@/components/OperatorSkillTooltip";
import { withMessages } from "@/i18n/features-client";
import { operatorPortraitFor } from "@/operatorPortraits";
import { withPageScrollbars } from "@/components/ui/page-scrollbar-boundary";

const DAY = 86_400_000;
const BEIJING_OFFSET = 8 * 3_600_000;
const weekdays = ["一", "二", "三", "四", "五", "六", "日"];
const dayFormat = new Intl.DateTimeFormat("zh-CN", { timeZone: "UTC", dateStyle: "long" });
const story = "https://ak.hypergryph.com/news/4913";
const rerun = "https://ak.hypergryph.com/news/2808";
const table = "https://github.com/Kengxxiao/ArknightsGameData/blob/master/zh_CN/gamedata/excel/gacha_table.json";
const date = (value: string) => Date.parse(value + "+08:00");
const format = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
type Entry = { title: string; kind: string; start: number; end: number; detail: string; source: string; sourceLabel: string; image?: string };
const announced = (title: string, kind: string, start: string, end: string, detail: string, source = story): Entry => ({
  title, kind, start: date(start), end: date(end) + 59_999, detail, source, sourceLabel: "官方公告",
});
const entries = [
  announced("星星不愿入睡", "活动", "2026-12-02T12:00", "2026-12-23T03:59", "活动商店开放至活动结束，关卡提前关闭。"),
  announced("美梦时间", "活动关卡", "2026-12-02T12:00", "2026-12-16T03:59", "「星星不愿入睡」"),
  announced("嬉闹惊梦", "活动关卡", "2026-12-09T16:00", "2026-12-16T03:59", "「星星不愿入睡」"),
  announced("惊奇幻想夜", "标准寻访", "2026-12-02T12:00", "2026-12-16T03:59", "6★ 莫菲丝 · 5★ 罗兰、杏仁"),
  announced("雪山降临1101", "活动兑换", "2026-11-22T04:00", "2026-12-06T03:59", "观测站后勤处仍可兑换，限时关卡已结束。", rerun),
  ...(["CLASSIC_DOUBLE_79_0_2", "DOUBLE_80_0_2"] as const).map((id): Entry => {
    const pool = pools[id];
    return {
      title: id.startsWith("CLASSIC") ? "中坚寻访轮换" : "标准寻访轮换",
      kind: "轮换卡池",
      start: pool.openTime * 1000,
      end: pool.endTime * 1000 + 999,
      detail: id + " · 本页仅展示开放时间",
      source: table,
      sourceLabel: "客户端解包",
    };
  }),
];

function stageOpening(entry: Entry, entries: Entry[], action = "开放") {
  if (entry.kind !== "活动关卡" || !entry.detail) return "";
  const starts = entries.filter(other =>
    other.kind === entry.kind && other.source === entry.source && other.detail === entry.detail
  ).map(other => other.start);
  const ordered = [...new Set(starts)].sort((a, b) => a - b);
  const label = ["普通关", "ex关", "S关"][ordered.indexOf(entry.start)];
  return label ? `${label}${action}` : "";
}

function PoolOperators({ pool, compact = false }: { pool: { six: string[]; five: string[] } | undefined; compact?: boolean }) {
  if (!pool?.six.length && !pool?.five.length) {
    return <p className="mt-2 text-sm text-muted-foreground">暂无可核验的 UP 名单。</p>;
  }
  return (
    <div className="mt-2 grid gap-2 border-t border-border pt-2">
      {([["6★ UP", pool.six], ["5★ UP", pool.five]] as const).map(([label, names]) => names.length > 0 && (
        <div key={label} className={compact ? "grid gap-1" : "grid grid-cols-[2.75rem_minmax(0,1fr)] items-start gap-2"}>
          <h4 className={compact ? "text-xs font-semibold text-muted-foreground" : "pt-2 text-xs font-semibold"}>{label}</h4>
          <ul className={compact ? "grid grid-cols-3 gap-0.5" : "flex flex-wrap gap-2"} aria-label={label}>
            {names.map(name => {
              const portrait = operatorPortraitFor(name);
              return <li key={name} className={compact ? "flex min-w-0 flex-col items-center gap-1 break-all text-center text-[11px] leading-tight" : "flex w-16 flex-col items-center gap-1 text-center text-xs"}>
                {portrait && <OperatorSkillTooltip name={name} trigger={
                  <button type="button" aria-label={`查看${name}的基建技能`} className={`${compact ? "w-full max-w-14" : "w-14"} cursor-help rounded focus-visible:outline-2 focus-visible:outline-ring`}>
                    <img src={portrait} alt="" width={56} height={56} loading="lazy" className="aspect-square h-auto w-full rounded border border-border object-cover" />
                  </button>
                } />}
                <span>{name}</span>
              </li>;
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

function Calendar() {
  const [feed, setFeed] = useState<Awaited<ReturnType<typeof getOfficialCalendar>>>();
  useEffect(() => {
    let active = true;
    const refresh = () => void getOfficialCalendar().then(data => { if (active) setFeed(data); }).catch(() => {});
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);
  const bySourceAndTitle = new Map(entries.filter(entry => !feed?.rotations || entry.kind !== "轮换卡池").map(entry => [`${entry.source}:${entry.title}`, entry]));
  for (const entry of feed?.entries ?? []) {
    const key = `${entry.source}:${entry.title}`;
    const fallback = bySourceAndTitle.get(key);
    bySourceAndTitle.set(key, { ...entry, detail: fallback?.detail || entry.detail });
  }
  const calendarEntries: Entry[] = [...bySourceAndTitle.values(), ...(feed?.rotations ?? [])];
  const [now, setNow] = useState<number>();
  useEffect(() => {
    const update = () => setNow(Date.now());
    update();
    const timer = window.setInterval(update, 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const today = now === undefined ? undefined : Math.floor((now + BEIJING_OFFSET) / DAY) * DAY;
  const [selection, setSelection] = useState<number>();
  const selectedDay = selection ?? today;
  const month = selectedDay === undefined ? undefined : new Date(selectedDay);
  const year = month?.getUTCFullYear() ?? 1970;
  const monthIndex = month?.getUTCMonth() ?? 0;
  const first = Date.UTC(year, monthIndex, 1);
  const offset = (new Date(first).getUTCDay() + 6) % 7;
  const days = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const grid = Array.from({ length: Math.ceil((offset + days) / 7) * 7 }, (_, i) => first + (i - offset) * DAY);
  const entriesOn = (day: number) => {
    const start = day - BEIJING_OFFSET;
    return calendarEntries.filter(entry => entry.start < start + DAY && entry.end >= start);
  };
  const selectedEntries = selectedDay === undefined ? [] : entriesOn(selectedDay);
  const isPool = (entry: Entry) => entry.kind === "轮换卡池" || entry.kind.includes("寻访");
  const poolFor = (entry: Entry) => {
    if (entry.source === story && entry.title === "惊奇幻想夜") return { six: ["莫菲丝"], five: ["罗兰", "杏仁"] };
    const id = entry.detail.split(" · ")[0];
    return feed?.up?.byId[id] ?? pools[id as keyof typeof pools];
  };
  const openActivities = selectedEntries.filter(entry => entry.kind === "活动" || entry.kind === "活动关卡");
  const openPools = selectedEntries.filter(isPool);
  const moveMonth = (delta: number) => setSelection(Date.UTC(year, monthIndex + delta, 1));
  return (
    <main lang="zh-CN" className="min-h-dvh bg-background px-4 py-5 text-foreground sm:px-8">
      <div className="mx-auto max-w-[1440px]">
        <Link to="/" className="inline-flex min-h-11 items-center gap-2 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft size={16} aria-hidden="true" />返回基建终端</Link>
        <header className="mb-5 mt-2 flex flex-wrap items-end justify-between gap-2 border-b border-border pb-4">
          <h1 className="flex items-center gap-3 border-l-4 border-[#ffd501] pl-3 text-2xl font-bold sm:text-3xl"><CalendarDays className="size-5 text-muted-foreground" aria-hidden="true" />活动日历</h1>
        </header>
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] xl:grid-cols-[minmax(0,1fr)_36rem]">
        {month && <section className="min-w-0 overflow-hidden rounded-xl border border-border bg-card shadow-sm" aria-label="月历">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/15 bg-[#242828] px-3 py-2 text-white sm:px-5 sm:py-3">
            <h2 className="text-xl font-semibold tabular-nums sm:text-2xl">{year} 年 {monthIndex + 1} 月</h2>
            <div className="flex items-center gap-1">
              <button type="button" onClick={() => moveMonth(-1)} aria-label="上个月" className="grid size-11 place-items-center rounded-md hover:bg-white/15"><ChevronLeft size={18} aria-hidden="true" /></button>
              <button type="button" onClick={() => setSelection(today)} className="min-h-11 rounded-md px-3 text-sm hover:bg-white/15">今天</button>
              <button type="button" onClick={() => moveMonth(1)} aria-label="下个月" className="grid size-11 place-items-center rounded-md hover:bg-white/15"><ChevronRight size={18} aria-hidden="true" /></button>
            </div>
          </div>
          <div className="grid grid-cols-7 bg-muted/45 text-center text-xs font-semibold text-muted-foreground">
            {weekdays.map(day => <span key={day} className="py-2">周{day}</span>)}
          </div>
          <div className="grid grid-cols-7 gap-px border-t border-border bg-border">
            {grid.map(day => {
              const date = new Date(day);
              const markers = entriesOn(day).flatMap(entry => {
                const start = day - BEIJING_OFFSET;
                const inDay = (time: number) => start <= time && time < start + DAY;
                if (entry.kind === "邮件奖励" || entry.kind === "闪断更新") {
                  return inDay(entry.start) ? [{ entry, label: entry.kind === "邮件奖励" ? "发放" : "" }] : [];
                }
                return [
                  ...(inDay(entry.start) ? [{ entry, label: stageOpening(entry, calendarEntries, "开启") || "开始" }] : []),
                  ...(inDay(entry.end) ? [{ entry, label: "结束" }] : []),
                ];
              });
              const stageName = (entry: Entry) => entry.detail.match(/^「([^」]+)」/)?.[1] ?? entry.title;
              const openingNames = new Set(markers.filter(m => m.label.endsWith("关开启"))
                .map(m => m.entry.source + ":" + stageName(m.entry)));
              const unique = new Map<string, { entry: Entry; label: string; featured: boolean }>();
              for (const { entry, label } of markers) {
                const stage = entry.kind === "活动关卡";
                const activity = stage || entry.kind === "活动" || entry.kind === "活动兑换";
                const name = stage ? stageName(entry) : entry.title;
                if (!stage && activity && label === "开始" && openingNames.has(entry.source + ":" + name)) continue;
                const caption = activity ? name + " " + (label === "结束" ? "关闭" : label)
                  : [label, entry.title].filter(Boolean).join(" · ");
                const key = activity ? entry.source + ":" + caption : entry.source + ":" + entry.detail + ":" + caption;
                unique.set(key, { entry, label: caption, featured: activity });
              }
              const items = [...unique.values()];
              const openings = items.filter(item => item.featured);
              const visible = [...openings, ...items.filter(item => !item.featured)].slice(0, Math.max(2, openings.length));
              const selected = day === selectedDay;
              const inMonth = date.getUTCMonth() === monthIndex;
              return <button key={day} type="button" aria-pressed={selected} aria-current={day === today ? "date" : undefined}
                aria-label={`${dayFormat.format(day)}，${items.length} 个起止节点${openings.map(item => "，" + item.label).join("")}`} onClick={() => setSelection(day)}
                className={`relative flex min-h-14 min-w-0 flex-col items-stretch bg-card p-1 text-left focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-ring sm:min-h-24 sm:p-2.5 ${selected ? "ring-2 ring-inset ring-[#d6a900]" : "hover:bg-muted"} ${inMonth ? "" : "bg-muted/35 text-muted-foreground"}`}>
                <span className={`inline-grid size-7 place-items-center rounded-full text-sm font-semibold tabular-nums ${day === today ? "bg-[#ffd501] text-black" : ""}`}>{date.getUTCDate()}</span>
                {openings.map(({ entry, label }) => <span key={entry.source + entry.title + label} className="text-[10px] leading-tight text-amber-700 sm:hidden">{label}</span>)}
                {items.length > 0 && <span className="ml-2 mt-1 flex gap-1 sm:hidden" aria-hidden="true">{items.slice(0, 3).map(({ entry, label }) => <span key={`${entry.source}:${entry.title}:${entry.detail}:${label}`} className={`size-1 rounded-full ${entry.kind.includes("寻访") || entry.kind === "轮换卡池" ? "bg-sky-500" : "bg-amber-500"}`} />)}</span>}
                <span className="mt-1 hidden space-y-1 sm:block">
                  {visible.map(({ entry, label }) => <span key={`${entry.source}:${entry.title}:${entry.start}:${entry.detail}:${label}`}
                    className={`block break-words rounded-r border-l-2 px-1.5 py-0.5 text-xs font-medium ${entry.kind.includes("寻访") || entry.kind === "轮换卡池" ? "border-sky-500 bg-sky-500/12" : "border-amber-500 bg-amber-500/12"}`} title={label}>{label}</span>)}
                  {items.length > visible.length && <span className="block text-xs text-muted-foreground">还有 {items.length - visible.length} 项</span>}
                </span>
              </button>;
            })}
          </div>
        </section>}
        <div className="grid min-w-0 gap-4">
        <section aria-label="所选日期开放情况" className="grid gap-4 rounded-xl border border-border bg-card p-4 shadow-sm">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-muted-foreground">{selectedDay !== undefined && dayFormat.format(selectedDay)} 开放活动</h2>
            <ul className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
              {openActivities.map(entry => <li key={`${entry.source}:${entry.title}`} className={entry.kind === "活动" ? "font-bold" : "text-sm text-muted-foreground"}>{entry.title}</li>)}
            </ul>
            {openActivities.length === 0 && <p className="mt-2 text-sm text-muted-foreground">暂无开放活动</p>}
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-muted-foreground">当日 UP 干员</h2>
            <div className="mt-2 grid grid-cols-3 gap-2">
              {openPools.map(entry => <div key={`${entry.source}:${entry.title}:${entry.detail}`} className="min-w-0 border-l border-border pl-3">
                <h3 className="text-sm font-semibold">{entry.title}</h3>
                <PoolOperators pool={poolFor(entry)} compact />
              </div>)}
            </div>
            {openPools.length === 0 && <p className="text-sm text-muted-foreground">暂无开放卡池</p>}
          </div>
        </section>
        <details className="min-w-0 overflow-hidden rounded-xl border border-border bg-card shadow-sm" aria-label="所选日期详情">
          <summary className="cursor-pointer bg-muted/35 px-4 py-3 text-sm font-semibold">{selectedDay === undefined ? "正在读取日期…" : dayFormat.format(selectedDay)} · 当日详情</summary>
          <div className="divide-y divide-border">
                {selectedEntries.map(entry => (
                  <article key={`${entry.source}:${entry.title}:${entry.start}:${entry.detail}`} className="min-w-0 p-4">
                    {entry.image && <img src={entry.image} referrerPolicy="no-referrer" alt="" width={1560} height={500} loading="lazy" className="mb-3 block h-auto w-full rounded-md" />}
                    <p className="text-xs font-medium text-muted-foreground">{entry.kind}</p>
                    <h3 className="mt-1 text-base font-semibold">{entry.title}</h3>
                    <p className="mt-2 text-sm tabular-nums">{format.format(entry.start)}{entry.kind !== "邮件奖励" && ` – ${format.format(entry.end)}`}</p>
                    {entry.kind !== "轮换卡池" && entry.detail && !(entry.title === "惊奇幻想夜" && entry.source === story) && (
                      <p className="mt-1 break-words text-sm text-muted-foreground">{stageOpening(entry, calendarEntries) ? `${entry.detail} ${stageOpening(entry, calendarEntries)}！` : entry.detail}</p>
                    )}
                    {entry.source === story && entry.title === "惊奇幻想夜" && <PoolOperators pool={{ six: ["莫菲丝"], five: ["罗兰", "杏仁"] }} />}
                    {entry.kind === "轮换卡池" && <PoolOperators pool={poolFor(entry)} />}
                  </article>
                ))}
            {selectedDay !== undefined && selectedEntries.length === 0 && <p className="p-4 text-sm text-muted-foreground">博士！ 还没有找到相关信息哦，要不要来采购部看看呢！</p>}
          </div>
        </details>
        </div>
        </div>
        <footer className="my-6 border-t border-border pt-4 text-sm text-muted-foreground">博士！ 到底了哦！</footer>
      </div>
    </main>
  );
}

export const Route = createFileRoute("/activity-calendar")({
  head: () => ({ meta: [{ title: "活动日历 · 可露希尔基建终端" }] }),
  component: withMessages(withPageScrollbars(Calendar), "apps/arknights/src/routes/activity-calendar.tsx"),
});
