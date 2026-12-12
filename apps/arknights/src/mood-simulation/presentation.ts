import type { MoodSimulationResult } from "./types.ts";
export function pointAt(result: MoodSimulationResult,time: number) {
  if (!result.points.length) return Object.fromEntries(result.names.map(n => [n, 24]));
  const t=Math.max(0,Math.min(result.total,time));
  let lo=0,hi=result.points.length;
  while (lo<hi) {const mid=(lo+hi)>>>1;if (result.points[mid]!.time<=t) lo=mid+1;else hi=mid;}
  const a=result.points[Math.max(0,lo-1)]!,b=result.points[lo];
  // points omit operators whose mood has stayed at 24; playback still returns all names.
  const full = (moods: Record<string, number>) => Object.fromEntries(result.names.map(n => [n,moods[n] ?? 24]));
  if (!b || b.time===a.time) return full(a.moods);
  const ratio=(t-a.time)/(b.time-a.time);
  return Object.fromEntries(result.names.map(n => {
    const from=a.moods[n] ?? 24,to=b.moods[n] ?? 24;
    return [n,from+(to-from)*ratio];
  }));
}
export function segmentAt<T extends { start: number; end: number; cycle: number; shift: number }>(
  result: { segments: readonly T[] },
  time: number,
): T {
  return result.segments.find((s) => s.start <= time && s.end > time) ?? result.segments[result.segments.length - 1]!;
}

export function moodSummary(result: MoodSimulationResult, name: string) {
  if (!result.points.length) {
    return { min: 24, max: 24, minTime: 0, maxTime: 0, red: [] as [number, number][], end: 24 };
  }
  let min=24,max=0,minTime=0,maxTime=0;
  const red: [number,number][]=[];
  for (let i=0;i<result.points.length;i++) {
    const p=result.points[i]!,v=p.moods[name] ?? 24;
    if (v<min) {min=v;minTime=p.time;}
    if (v>max) {max=v;maxTime=p.time;}
    const next=result.points[i+1];
    if (v===0 && next && next.moods[name]===0 && next.time>p.time) {
      const last=red[red.length-1];
      if (last && last[1]===p.time) last[1]=next.time; else red.push([p.time,next.time]);
    }
  }
  return {min,max,minTime,maxTime,red,end:result.points[result.points.length-1]!.moods[name] ?? 24};
}

export function shiftMoodSummaries(result: MoodSimulationResult, name: string) {
  const byShift = new Map<string, { cycle: number; shift: number; start: number; end: number; segments: typeof result.segments }>();
  for (const segment of result.segments) {
    const key = `${segment.cycle}:${segment.shift}`;
    const existing = byShift.get(key);
    if (existing) {
      existing.start = Math.min(existing.start, segment.start);
      existing.end = Math.max(existing.end, segment.end);
      existing.segments.push(segment);
    } else {
      byShift.set(key, {
        cycle: segment.cycle,
        shift: segment.shift,
        start: segment.start,
        end: segment.end,
        segments: [segment],
      });
    }
  }
  const eps = 1e-12;
  return [...byShift.values()].map((group) => {
    let min = pointAt(result, group.start)[name] ?? 24;
    let drain = 0;
    let totalDuration = 0;
    const seenIntervals = new Set<number>();
    for (const segment of group.segments) {
      totalDuration += Math.max(0, segment.end - segment.start);
      min = Math.min(min, pointAt(result, segment.start)[name] ?? 24);
      for (let i = 0; i < result.points.length - 1; i++) {
        if (seenIntervals.has(i)) continue;
        const a = result.points[i]!, b = result.points[i + 1]!;
        // Same-time jumps are events, not hourly consumption.
        if (a.time < segment.start - eps || b.time > segment.end + eps || b.time <= a.time) continue;
        seenIntervals.add(i);
        min = Math.min(min, a.moods[name] ?? 24, b.moods[name] ?? 24);
        drain += (a.moods[name] ?? 24) - (b.moods[name] ?? 24);
      }
    }
    return {
      start: group.start,
      end: group.end,
      cycle: group.cycle,
      shift: group.shift,
      rooms: group.segments[0]!.rooms,
      min,
      meanNet: totalDuration > 0 ? drain / totalDuration : 0,
    };
  });
}
