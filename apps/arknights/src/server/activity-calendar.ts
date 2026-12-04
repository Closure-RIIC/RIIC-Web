import operators from "@riic/arknights-domain/generated/arkntools/operator-catalog.json" with { type: "json" };
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const origin = "https://ak.hypergryph.com";
const ttl = 30 * 60_000;
const dateRange = /(\d{1,2})月(\d{1,2})日\s*(\d{2}:\d{2})\s*[-—–~至]\s*(\d{1,2})月(\d{1,2})日\s*(\d{2}:\d{2})/;
const poolSource = "https://raw.githubusercontent.com/Kengxxiao/ArknightsGameData/master/zh_CN/gamedata/excel/gacha_table.json";
const snapshotPath = () => resolve(process.env.ARKNIGHTS_INFRA_DATA_DIR || ".tmp", "activity-calendar.json");
type Snapshot = {
  announcements: Awaited<ReturnType<typeof collect>> | null;
  rotations: Awaited<ReturnType<typeof collectRotations>> | null;
  up?: Awaited<ReturnType<typeof collectUp>> | null;
};

async function readSnapshot(): Promise<Snapshot> {
  try {
    return JSON.parse(await readFile(snapshotPath(), "utf8")) as Snapshot;
  } catch {
    return { announcements: null, rotations: null };
  }
}

async function html(path: string) {
  const response = await fetch(origin + path, { signal: AbortSignal.timeout(20_000), redirect: "error" });
  if (!response.ok) throw new Error(`Official news returned ${response.status}`);
  return response.text();
}

async function collect() {
  const index = await html("/news");
  const candidates = [...new Map([...index.matchAll(/\\"cid\\":\\"(\d{1,8})\\"[^{}]*?\\"title\\":\\"([^"]+?)\\"[^{}]*?\\"displayTime\\":(\d+)/g)]
    .map(match => [match[1], match])).values()];
  if (!candidates.length) throw new Error("Official news index format changed");
  const entries = (await Promise.all(candidates.map(async ([, id, headline, timestamp]) => {
    const source = `${origin}/news/${id}`;
    const article = (await html(`/news/${id}`)).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
    const page = article.split("<script").filter(part => part.includes('data-width="1560"')).join("");
    const publication = Number(timestamp) * 1000;
    const year = new Date(publication + 8 * 3_600_000).getUTCFullYear();
    const parse = (y: number, month: string, day: string, time: string) =>
      Date.parse(`${y}-${month.padStart(2, "0")}-${day.padStart(2, "0")}T${time}:00+08:00`);
    let title = "";
    let kind = "";
    let image: string | undefined;
    const body = [...article.matchAll(/<p\b[^>]*>(.*?)<\/p>/gs)].map(([, p]) =>
      p!.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").replace(/&#(x[\da-f]+|\d+);/gi, (_, n: string) => {
        const code = Number(n.replace(/^x/i, "0x"));
        return code <= 0x10ffff ? String.fromCodePoint(code) : "";
      }).trim()).filter(Boolean).join("\n");
    const notices = [];
    const date = /(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日\s*(\d{1,2}:\d{2})/;
    const when = (m: RegExpMatchArray) => (m[1] ? [Number(m[1])] : [year - 1, year, year + 1])
      .map(y => parse(y, m[2]!, m[3]!, m[4]!.padStart(5, "0")))
      .sort((a, b) => Math.abs(a - publication) - Math.abs(b - publication))[0]!;
    const window = /闪断更新时间[：:]\s*([^\n]+)/.exec(body)?.[1];
    const flash = window?.match(date);
    if (flash && window) {
      const start = when(flash);
      const until = window.slice(flash.index! + flash[0].length).match(/^\s*[~～至—–-]\s*(\d{1,2}):(\d{2})/);
      const [hour, minute] = flash[4]!.split(":").map(Number);
      const duration = until ? (Number(until[1]) * 60 + Number(until[2]) - hour! * 60 - minute! + 1440) % 1440 : 0;
      notices.push({ title: "闪断更新", kind: "闪断更新", start, end: start + duration * 60000,
        detail: /闪断补偿[：:]\s*([^\n]+)/.exec(body)?.[0] ?? "", source, sourceLabel: "官方公告" });
    }
    const reward = /(?:奖励内容|邮件内容)[：:]\s*([^\n]+)/.exec(body)?.[1];
    const delivery = /(?:发放时间|发放日期|发送时间)[：:]\s*([^\n]+)/.exec(body)?.[1];
    const issued = delivery?.match(date);
    if (reward && issued) {
      const start = when(issued);
      notices.push({ title: headline + " 邮件奖励", kind: "邮件奖励", start, end: start,
        detail: [reward, delivery?.match(/邮件领取有效期[：:]\s*\d+\s*[日天]/)?.[0]].filter(Boolean).join("。"), source, sourceLabel: "官方公告" });
    }
    if (!/活动预告|寻访/.test(headline!)) return notices;
    const activities = [...page.matchAll(/<img\b[^>]*>|<p\b[^>]*>(.*?)<\/p>/gs)].flatMap(([tag, paragraph]) => {
      if (!paragraph) {
        image = /src="(https:\/\/web\.hycdn\.cn\/upload\/image\/[\w/.-]+)"/.exec(tag)?.[1];
        return [];
      }
      const line = paragraph.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").trim();
      if (/^[一二三四五六七八九十]+、/.test(line)) {
        title = /[「【]([^」】]+)[」】]/.exec(line)?.[1] ?? "";
        kind = /寻访/.test(line) ? "限时寻访" : /SideStory|活动开启/.test(line) ? "活动" : "";
      }
      const range = dateRange.exec(line);
      if (!title || !kind || !range) return [];
      const phase = /^◆?「([^」]+)」.*开启时间[：:]/.exec(line)?.[1];
      if (!phase && !/^活动时间[：:]/.test(line)) return [];
      const [, sm, sd, st, em, ed, et] = range as unknown as [string, string, string, string, string, string, string];
      const first = parse(year, sm, sd, st);
      const startYear = first < publication - 180 * 86_400_000 ? year + 1 : year;
      const start = parse(startYear, sm, sd, st);
      const end = parse(startYear + Number(Number(em) < Number(sm)), em, ed, et) + 59_999;
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
      return [{ title: phase ?? title, kind: phase ? "活动关卡" : kind, start, end,
        detail: phase ? `「${title}」` : "", source, sourceLabel: "官方公告", image: phase ? undefined : image }];
    });
    return [...activities, ...notices];
  }))).flat();
  if (!entries.length) throw new Error("No dated entries found in official announcements");
  return { entries, updatedAt: Date.now() };
}

async function collectRotations() {
  const response = await fetch(poolSource, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`Gacha table returned ${response.status}`);
  const { gachaPoolClient } = await response.json() as {
    gachaPoolClient?: { gachaPoolId: string; gachaRuleType: string; openTime: number; endTime: number }[];
  };
  if (!Array.isArray(gachaPoolClient) || gachaPoolClient.length < 300) throw new Error("Incomplete gacha table");
  const entries = gachaPoolClient.flatMap(pool => {
    const { gachaPoolId: id, gachaRuleType: rule, openTime, endTime } = pool;
    if (typeof id !== "string" || !["DOUBLE", "CLASSIC", "CLASSIC_DOUBLE"].includes(rule)
      || !Number.isSafeInteger(openTime) || !Number.isSafeInteger(endTime) || openTime <= 0 || endTime <= openTime) return [];
    return [{
      title: rule === "DOUBLE" ? "标准寻访轮换" : "中坚寻访轮换",
      kind: "轮换卡池", start: openTime * 1000, end: endTime * 1000 + 999,
      detail: `${id} · 本页仅展示开放时间`, source: poolSource, sourceLabel: "客户端解包",
    }];
  });
  if (!entries.length) throw new Error("No rotations found in gacha table");
  return { entries, updatedAt: Date.now() };
}

const upSource = "https://weedy.prts.wiki/gacha_table.json";

async function collectUp() {
  const response = await fetch(upSource, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`UP table returned ${response.status}`);
  type Pool = {
    gachaPoolId: string;
    gachaPoolDetail?: { detailInfo?: { upCharInfo?: { perCharList?: { rarityRank: number; charIdList: string[] }[] } } };
  };
  const { gachaPoolClient } = await response.json() as { gachaPoolClient?: Pool[] };
  if (!Array.isArray(gachaPoolClient) || gachaPoolClient.length < 300) throw new Error("Incomplete UP table");
  const names = new Map(operators.map(operator => [operator.id, operator.name]));
  const byId: Record<string, { six: string[]; five: string[] }> = {};
  for (const pool of gachaPoolClient) {
    const groups = pool.gachaPoolDetail?.detailInfo?.upCharInfo?.perCharList;
    if (!Array.isArray(groups) || typeof pool.gachaPoolId !== "string") continue;
    const list = (rank: number) => [...new Set(groups
      .filter(group => group.rarityRank === rank && Array.isArray(group.charIdList))
      .flatMap(group => group.charIdList.map(id => names.get(id) ?? id)))];
    const six = list(5);
    const five = list(4);
    if (six.length || five.length) byId[pool.gachaPoolId] = { six, five };
  }
  if (Object.keys(byId).length < 300) throw new Error("Incomplete UP lists");
  return { byId, source: upSource, updatedAt: Date.now() };
}

export async function refreshActivityCalendar() {
  const [announcements, rotations, up] = await Promise.allSettled([collect(), collectRotations(), collectUp()]);
  for (const result of [announcements, rotations, up]) {
    if (result.status === "rejected") console.warn("[activity-calendar] refresh failed:", result.reason);
  }
  if (announcements.status === "rejected" && rotations.status === "rejected" && up.status === "rejected") return false;
  const previous = await readSnapshot();
  const next: Snapshot = {
    announcements: announcements.status === "fulfilled" ? announcements.value : previous.announcements,
    rotations: rotations.status === "fulfilled" ? rotations.value : previous.rotations,
    up: up.status === "fulfilled" ? up.value : previous.up,
  };
  const path = snapshotPath();
  const temporary = `${path}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporary, JSON.stringify(next), "utf8");
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => {});
  }
  return announcements.status === "fulfilled" && rotations.status === "fulfilled" && up.status === "fulfilled";
}

export function startActivityCalendarRefresh() {
  let refreshing = false;
  let nextRefresh = 0;
  const refresh = async () => {
    if (refreshing || Date.now() < nextRefresh) return;
    refreshing = true;
    try { nextRefresh = Date.now() + (await refreshActivityCalendar() ? ttl : 60_000); }
    catch (error) { console.warn("[activity-calendar] snapshot update failed:", error); }
    finally { refreshing = false; }
  };
  void refresh();
  const timer = setInterval(() => void refresh(), 60_000);
  timer.unref();
  return () => clearInterval(timer);
}

export async function readActivityCalendar() {
  const { announcements, rotations, up } = await readSnapshot();
  return { up: up ?? null, entries: announcements?.entries ?? [], updatedAt: announcements?.updatedAt ?? null,
    rotations: rotations?.entries ?? null, rotationsUpdatedAt: rotations?.updatedAt ?? null };
}
