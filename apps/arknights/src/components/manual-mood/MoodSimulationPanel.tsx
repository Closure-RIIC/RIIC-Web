"use client";
import { useLocale as useRawLocale } from "use-intl";
import { createLocalizer as createRawLocalizer } from "@riic/arknights-domain/i18n/localize";
import type RawMessages from "../../../messages/zh-CN/AK_Raw_components_manual_mood_MoodSimulationPanel.json";
const rawText = createRawLocalizer<typeof RawMessages>("AK_Raw_components_manual_mood_MoodSimulationPanel");


import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useLocale, useTranslations } from "use-intl";
import { Pause, Play, RotateCcw } from "lucide-react";
import { CartesianGrid, Line, LineChart, ReferenceArea, ReferenceLine, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Accordion, AccordionItem, AccordionPanel, AccordionTrigger } from "@/components/ui/accordion";
import { Combobox, ComboboxContent, ComboboxInput, ComboboxItem, ComboboxList } from "@/components/ui/combobox";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogBody } from "@/components/ui/dialog";
import { ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart";
import { Skeleton } from "@/components/ui/skeleton";
import { manualScheduleToMaa, type ManualScheduleDraft } from "@/manual-schedule";
import { DEFAULT_MANUAL_SHIFT_START_TIME } from "@/manual-schedule-config";
import { planToRows, type RoomRow } from "@/schedule";
import { withRecyclingRoom } from "@/recycling-room";
import { addOperatorPresentations } from "@/schedule-presentation";
import { localizedBuildingSkill, localizedOperatorName, localizedRoomTitle } from "@/i18n/game-data";
import { useGameCatalog } from "@/i18n/game-data-client";
import { moodSummary, segmentAt, shiftMoodSummaries } from "@/mood-simulation/presentation";
import { createMoodPlayback, moodPlaybackInput, moodPlaybackReducer, type MoodPlaybackAction, type MoodPlaybackState } from "@/mood-simulation/playback";
import { MOOD_STORAGE_KEY, pruneSettings, readSettings, resolveFiammettaRule } from "@/mood-simulation/settings";
import { defaultMoodSettings, type FiammettaRule, type MoodSeriesPoint, type MoodSettings, type MoodSimulationInput, type MoodSimulationResult, type MoodWorkerResponse } from "@/mood-simulation/types";
import { MoodDetailStore, MoodPlaybackStore, MoodViewStore, MoodVisibilityStore, useMood, useMoodCursor, useMoodDetail } from "@/mood-view-store";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";

function MoodSelect({label,value,options,onChange,className="w-44"}: {
  label:string;value:string;options:{value:string;label:string}[];onChange:(value:string) => void;className?:string;
}) {
  const selected=options.find(option => option.value===value) ?? null;
  return <Combobox items={options} filteredItems={options} value={selected} inputValue={selected?.label ?? ""}
    itemToStringValue={option => option.label} isItemEqualToValue={(option,current) => option.value===current.value}
    onValueChange={option => {if(option) onChange(option.value);}}>
    <ComboboxInput aria-label={label} readOnly className={`h-9 max-w-full ${className}`}/>
    <ComboboxContent><ComboboxList>{option => <ComboboxItem key={option.value} value={option}>{option.label}</ComboboxItem>}</ComboboxList></ComboboxContent>
  </Combobox>;
}
const round=(n: number) => Math.round(n*100)/100;
const DETAIL_REFRESH_MS = 80;

function reducePlaybackAtCursor(state: MoodPlaybackState, update: {action: MoodPlaybackAction; cursor: number}) {
  return moodPlaybackReducer(state,update.action,update.cursor);
}

const MoodAwareOperatorButton = memo(function MoodAwareOperatorButton({store,operator,label,selected,onSelect}: {
  store:MoodViewStore;operator:string;label:string;selected:boolean;onSelect:(name:string) => void;
}) {
  const readout=useRef<HTMLSpanElement>(null);
  const initialMood=store.getMood(operator);
  useLayoutEffect(() => {
    const element=readout.current!;
    const update=() => {
      const mood=store.getMood(operator);
      const text=String(round(mood)), exhausted=String(mood===0);
      if (element.textContent!==text) element.textContent=text;
      if (element.dataset.exhausted!==exhausted) element.dataset.exhausted=exhausted;
    };
    update();
    return store.subscribeMood(operator,update);
  },[store,operator]);
  return <Button variant={selected?"secondary":"ghost"} aria-pressed={selected} className="justify-between gap-1 px-2" onClick={() => onSelect(operator)}>
    <span className="truncate">{label}</span>
    <span ref={readout} className="font-number text-muted-foreground data-[exhausted=true]:text-destructive" data-exhausted={initialMood===0}>{round(initialMood)}</span>
  </Button>;
});

const MoodOperatorList = memo(function MoodOperatorList({store,names,selected,onSelect,name}: {
  store:MoodViewStore; names:string[]; selected:string; onSelect:(name:string) => void; name:(operator:string) => string;
}) {
  const t=useTranslations("MoodSimulation");
  const [query,setQuery]=useState("");
  const visibleNames=useMemo(() => names.filter(n => n.toLowerCase().includes(query.toLowerCase()) || name(n).toLowerCase().includes(query.toLowerCase())),[names,query,name]);
  return <div className="min-w-0 space-y-2">
    <Input aria-label={t("search")} placeholder={t("search")} value={query} onChange={e => setQuery(e.target.value)}/>
    <ScrollArea className="max-h-72 xl:max-h-[440px]" viewportClassName="grid grid-cols-2 gap-1 xl:grid-cols-1" role="group" aria-label={t("operators")}>
      {visibleNames.map(n => <MoodAwareOperatorButton key={n} store={store} operator={n} label={name(n)} selected={selected===n} onSelect={onSelect}/>)}
    </ScrollArea>
  </div>;
});

const MoodSelectedValue = memo(function MoodSelectedValue({store,name}: {store:MoodViewStore;name:string}) {
  const mood=useMood(store,name);
  return <>{round(mood)}</>;
});

const MoodCursorOverlay = memo(function MoodCursorOverlay({playback,width,total}: {playback:MoodPlaybackStore;width:number;total:number}) {
  const cursor=useMoodCursor(playback);
  if (width<=0 || total<=0) return null;
  const offset=(Math.max(0,Math.min(cursor,total))/total)*Math.max(0,width-42);
  return <div aria-hidden className="pointer-events-none absolute w-[1.5px]" style={{left:30,transform:`translateX(${offset}px)`,top:12,bottom:30,backgroundColor:"var(--foreground)"}}/>;
});

function moodAt(points: MoodSeriesPoint[], time: number): number {
  let low=0,high=points.length;
  while (low<high) {
    const middle=(low+high)>>1;
    if (points[middle]!.time<=time) low=middle+1;
    else high=middle;
  }
  const before=points[low-1],after=points[low];
  if (!before) return after?.mood ?? 24;
  if (!after || after.time===before.time) return before.mood;
  return before.mood+(after.mood-before.mood)*(time-before.time)/(after.time-before.time);
}

const MoodFrameWriter = function MoodFrameWriter({playback,result,store,selected}: {
  playback:MoodPlaybackStore; result:MoodSimulationResult|null; store:MoodViewStore;
  selected:string;
}) {
  useEffect(() => {
    if (!result) return;
    const update=() => {
      const cursor=playback.getCursor();
      const moods: Record<string,number> = {};
      for (const {names,points} of result.series) {
        const mood = moodAt(points,cursor);
        if (mood===24) continue;
        for (const name of names) moods[name]=mood;
      }
      store.setFrame(moods,selected);
    };
    update();
    return playback.subscribe(update);
  },[playback,result,store,selected]);
  return null;
};

const MoodDetailRequester = function MoodDetailRequester({playback,result,selected,pending,requestDetail}: {
  playback:MoodPlaybackStore; result:MoodSimulationResult|null; selected:string; pending:boolean;
  requestDetail:(time:number,name:string) => void;
}) {
  useEffect(() => {
    if (pending || !result || !selected) return;
    let lastTime: number | undefined;
    let lastSent=-Infinity;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const send=() => {
      timer=undefined;
      let low=0,high=result.points.length;
      const cursor=playback.getCursor();
      while (low<high) {
        const middle=(low+high)>>1;
        if (result.points[middle]!.time<=cursor) low=middle+1;
        else high=middle;
      }
      const time=result.points[Math.max(0,low-1)]?.time ?? 0;
      if (time===lastTime) return;
      lastTime=time;
      lastSent=performance.now();
      requestDetail(time,selected);
    };
    const unsubscribe=playback.subscribe(() => {
      if (timer!==undefined) return;
      const delay=DETAIL_REFRESH_MS-(performance.now()-lastSent);
      if (delay>0) timer=setTimeout(send,delay);
      else send();
    });
    send();
    return () => { unsubscribe();clearTimeout(timer); };
  },[playback,result,selected,pending,requestDetail]);
  return null;
};

const MoodCurrentTime = memo(function MoodCurrentTime({playback,clock,total}: {playback:MoodPlaybackStore;clock:(hours:number) => string;total:number}) {
  const cursor=useMoodCursor(playback);
  return <output className="ml-auto font-number text-sm" data-mood-time={cursor}>{clock(cursor)} / {clock(total)}</output>;
});

const MoodPlaybackToolbar = memo(function MoodPlaybackToolbar({playback,total,valid,settings,setSettings,playing,togglePlay,setTime,speed,setSpeed,clock}: {
  playback:MoodPlaybackStore; total:number; valid:boolean; settings:MoodSettings;
  setSettings:(updater:(current:MoodSettings) => MoodSettings) => void; playing:boolean; togglePlay:() => void; setTime:(time:number) => void;
  speed:number; setSpeed:(speed:number) => void; clock:(hours:number) => string;
}) {
  const t=useTranslations("MoodSimulation");
  return <div className="flex flex-wrap items-center gap-2" data-mood-playback-controls>
    <div className="flex items-center gap-2 text-sm"><span>{t("cycles")}</span><MoodSelect label={t("cycles")} className="w-20" value={String(settings.cycles)} onChange={value => setSettings(current => ({...current,cycles:Number(value)}))} options={[1,2,3,4,5,6,7].map(n => ({value:String(n),label:String(n)}))}/></div>
    <Button disabled={!valid} onClick={togglePlay}>{playing?<Pause/>:<Play/>}{playing?t("pause"):t("play")}</Button>
    <Button variant="outline" disabled={!valid} onClick={() => setTime(0)}><RotateCcw/>{t("reset")}</Button>
    <MoodSelect label={t("speed")} className="w-28" value={String(speed)} onChange={value => setSpeed(Number(value))} options={[1,60,600,3600].map(n => ({value:String(n),label:`${n}×`}))}/>
    <MoodCurrentTime playback={playback} clock={clock} total={total}/>
  </div>;
});

const MoodTimelineSlider = memo(function MoodTimelineSlider({playback,total,valid,setTime,togglePlay}: {
  playback:MoodPlaybackStore; total:number; valid:boolean; setTime:(time:number) => void; togglePlay:() => void;
}) {
  const t=useTranslations("MoodSimulation");
  const slider=useRef<HTMLInputElement>(null);
  const pendingSeek=useRef<{frame:number;time:number} | null>(null);
  const flushSeek=() => {
    const seek=pendingSeek.current;
    if (!seek) return;
    cancelAnimationFrame(seek.frame);
    pendingSeek.current=null;
    setTime(seek.time);
  };
  useLayoutEffect(() => {
    const update=() => {
      // During a drag the native thumb already displays the most recent input.
      if (pendingSeek.current || !slider.current) return;
      const cursor=playback.getCursor();
      if (slider.current.valueAsNumber!==cursor) slider.current.value=String(cursor);
    };
    update();
    const unsubscribe=playback.subscribe(update);
    return () => {
      unsubscribe();
      if (pendingSeek.current) cancelAnimationFrame(pendingSeek.current.frame);
      pendingSeek.current=null;
    };
  },[playback,total,valid,setTime]);
  return <input ref={slider} type="range" className="w-full accent-primary" aria-label={t("timeline")} min={0} max={total} step={1/60} defaultValue={0} disabled={!valid}
    onChange={e => {
      const time=e.currentTarget.valueAsNumber;
      if (pendingSeek.current) pendingSeek.current.time=time;
      else pendingSeek.current={time,frame:requestAnimationFrame(flushSeek)};
    }} onPointerUp={flushSeek} onPointerCancel={flushSeek} onBlur={flushSeek}
    onKeyDown={e => {
      if (e.code==="Space") {
        e.preventDefault();flushSeek();togglePlay();
      } else if (e.key==="ArrowRight" || e.key==="ArrowLeft") {
        e.preventDefault();
        const time=Math.max(0,Math.min(total,e.currentTarget.valueAsNumber+(e.key==="ArrowRight"?.25:-.25)));
        flushSeek();
        e.currentTarget.value=String(time);
        setTime(time);
      }
    }}/>;
});

const MoodShiftStats = memo(function MoodShiftStats({stats}: {
  stats:{start:number;cycle:number;shift:number;min:number;meanNet:number}[];
}) {
  const t=useTranslations("MoodSimulation");
  return <details><summary className="cursor-pointer text-sm text-muted-foreground">{t("shiftStats")}</summary>
    <ScrollArea direction="both" className="mt-2 max-h-48"><table className="w-full text-left text-sm"><thead><tr><th>{t("shiftLabel")}</th><th>{t("minimum")}</th><th>{t("meanNet")}</th></tr></thead><tbody>
      {stats.map(s => <tr key={s.start}><td className="py-1">{t("position",{cycle:s.cycle+1,shift:s.shift+1})}</td><td className="font-number">{round(s.min)}</td><td className="font-number">{round(s.meanNet)}</td></tr>)}
    </tbody></table></ScrollArea>
  </details>;
});

const MoodEventsList = memo(function MoodEventsList({events,name,roomName,clock}: {
  events:MoodSimulationResult["events"];
  name:(operator:string) => string;
  roomName:(room:string) => string;
  clock:(hours:number) => string;
}) {
  const t=useTranslations("MoodSimulation");
  return <details><summary className="cursor-pointer text-sm text-muted-foreground">{t("events")}</summary><ScrollArea className="mt-2 max-h-48"><ul className="space-y-1 text-sm">{events.map((e,i) => <li key={i}><span className="font-number">{clock(e.time)}</span> · {t(e.kind)} · {name(e.operator)}{e.target?` → ${name(e.target)}`:""}{e.room?` · ${roomName(e.room)}`:""}{e.reason?` · ${t(e.reason)}`:""}</li>)}</ul></ScrollArea></details>;
});

const MoodChart = memo(function MoodChart({chart,total,clock,red,segments,events,moodLabel}: {
  chart: {time:number;mood:number}[];
  total: number;
  clock: (hours: number) => string;
  red?: [number,number][];
  segments: MoodSimulationResult["segments"];
  events: MoodSimulationResult["events"];
  moodLabel: string;
}) {
  return <ChartContainer className="h-[280px] min-h-[280px] w-full sm:h-[320px]" config={{mood:{label:moodLabel,theme:{light:"oklch(0.58 0.14 166)",dark:"oklch(0.72 0.13 166)"}}}}>
    <LineChart accessibilityLayer data={chart} margin={{left:0,right:12,top:12,bottom:0}}>
      <CartesianGrid vertical={false} strokeDasharray="3 4"/><XAxis dataKey="time" type="number" domain={[0,total]} tickFormatter={clock} minTickGap={50} axisLine={false} tickLine={false} tickMargin={10}/><YAxis domain={[0,24]} ticks={[0,6,12,18,24]} width={30} axisLine={false} tickLine={false} tickMargin={8}/>
      <ChartTooltip cursor={{stroke:"var(--border)",strokeDasharray:"3 3"}} content={<ChartTooltipContent indicator="line" labelFormatter={(_label,payload) => clock(Number(payload[0]?.payload.time ?? 0))} formatter={value => <span className="font-number">{round(Number(value))} / 24</span>}/>}/>
      <ChartLegend content={<ChartLegendContent/>}/>
      {red?.map(([a,b]) => <ReferenceArea key={a} x1={a} x2={b} fill="var(--destructive)" fillOpacity={.12}/>)}
      {segments.slice(1).map(s => <ReferenceLine key={s.start} x={s.start} stroke="var(--border)" strokeDasharray="3 3"/>)}
      {events.map((e,i) => <ReferenceLine key={i} x={e.time} stroke={e.kind==="idle"?"var(--chart-2)":"var(--chart-3)"} strokeDasharray="2 3"/>)}
      <Line type="linear" dataKey="mood" stroke="var(--color-mood)" strokeWidth={2} dot={false} isAnimationActive={false}/>
    </LineChart>
  </ChartContainer>;
});
const MoodDetailPanel = memo(function MoodDetailPanel({store,selected,name}: {
  store: MoodDetailStore; selected: string; name: (operator: string) => string;
}) {
  const t=useTranslations("MoodSimulation"), locale=useLocale(), gameCatalog=useGameCatalog();
  const state=useMoodDetail(store);
  const detail=state?.name===selected ? state.rate : null;
  if (!detail) return null;
  return <div className="space-y-2">
    <p className="text-sm">{t("rates",{consume:round(detail.consume),recover:round(detail.recover),net:round(detail.net)})}</p>
    <details><summary className="cursor-pointer text-sm text-muted-foreground">{t("ledger")}</summary><ScrollArea direction="both" className="mt-2 max-h-64 rounded-md border">
      <table className="w-full text-sm"><thead><tr className="border-b text-left"><th className="p-2">{t("source")}</th><th className="p-2">{t("effect")}</th><th className="p-2">{t("value")}</th></tr></thead><tbody>{detail.items.map((item,i) => <tr key={i} className={item.applied?"":"text-muted-foreground line-through"}><td className="p-2">{item.owner?name(item.owner):t("base")}{item.skill?` · ${localizedBuildingSkill(item.skill.split("#")[0]!,locale,{name:item.label,description:""},gameCatalog).name}`:""}</td><td className="p-2">{t(item.side==="consume"?"consume":"recover")}</td><td className="p-2 font-number">{round(item.value)}</td></tr>)}</tbody></table>
    </ScrollArea></details>
  </div>;
});

export type MoodBoardState = {rows:RoomRow[];shift:number;cycle:number;store:MoodViewStore};
export default function MoodSimulationPanel({layout,operbox,draft,fiammettaEnabled,onFiammettaEnabledChange,onTargetChange,renderBoard,renderSummary,settingsOpen,onSettingsOpenChange,view,onViewChange,posterContent}: {
  layout: BaseBlueprint; operbox: OperBoxEntry[]; draft: ManualScheduleDraft; fiammettaEnabled: boolean;
  onFiammettaEnabledChange: (enabled: boolean) => void;
  onTargetChange: (shift: number,target: string | null) => void;
  renderBoard: (simulation: MoodBoardState | null, visibility?: MoodVisibilityStore) => ReactNode;
  renderSummary?: (state: {replay:boolean;shift:number|null}) => ReactNode;
  view?: string;
  onViewChange?: (value: string) => void;
  posterContent?: ReactNode;
  settingsOpen:boolean;
  onSettingsOpenChange:(open:boolean) => void;
}) {
  const rawLocale = useRawLocale();
  const t=useTranslations("MoodSimulation"),locale=useLocale(),gameCatalog=useGameCatalog();
  const controlId=useId();
  const chartRef=useRef<HTMLDivElement|null>(null);
  const [chartWidth,setChartWidth]=useState(0);
  const [idleExpanded,setIdleExpanded]=useState<string[]>([]);
  const name=useCallback((n: string) => localizedOperatorName(n,locale,gameCatalog),[locale,gameCatalog]);
  const signature=useMemo(() => JSON.stringify(draft.shifts.map(s => s.rooms)),[draft.shifts]);
  const [settings,setSettings]=useState<MoodSettings>(defaultMoodSettings);
  const [ready,setReady]=useState(false);
  const [localMode,setLocalMode]=useState("edit");
  const mode=view ?? localMode;
  const setMode=useCallback((value: string) => {setLocalMode(value);onViewChange?.(value);},[onViewChange]);
  const [storageWarning,setStorageWarning]=useState(false),[speed,setSpeed]=useState(1);
  const [selected,setSelected]=useState("");
  const [pendingSkills,setPendingSkills]=useState<{calculationKey:string;entries:readonly {name:string;skillId:string;skillName:string}[]}|null>(null);
  const [playback]=useState(() => new MoodPlaybackStore());
  const [moodStore]=useState(() => new MoodViewStore(setSelected));
  const [detailStore]=useState(() => new MoodDetailStore());
  const worker=useRef<Worker|null>(null),requestId=useRef(0),detailId=useRef(0);
  const requestDetail=useCallback((time:number,name:string) => {
    worker.current?.postMessage({id:++detailId.current,type:"detail",time,name});
  },[]);
  const initialSignature=useRef(signature);
  const configScope=useMemo(() => JSON.stringify({shifts:draft.shifts.length,names:[...new Set([...operbox.filter(o => o.own).map(o => o.name),...draft.shifts.flatMap(s => Object.values(s.rooms).flatMap(r => r.operators.filter(Boolean)))])]}),[draft.shifts,operbox]);
  const input=useMemo<MoodSimulationInput>(() => ({layout,operbox,draft,settings,fiammettaEnabled}),[layout,operbox,draft,settings,fiammettaEnabled]);
  const navigationInput=useMemo(() => moodPlaybackInput(input),[input]);
  const {calculationKey,activeShift}=navigationInput;
  const [navigation,dispatch]=useReducer(reducePlaybackAtCursor,navigationInput,createMoodPlayback);
  const dispatchPlayback=useCallback((action: MoodPlaybackAction) => dispatch({action,cursor:playback.getCursor()}),[playback]);
  // Reconcile before painting; the external clock continues to update only its subscribers.
  if (navigation.input.calculationKey!==calculationKey || navigation.input.activeShift!==activeShift) {
    dispatchPlayback({type:"input",input:navigationInput});
  }
  const {result,error,playing}=navigation;
  const pending=!ready || navigation.status==="pending";
  useLayoutEffect(() => {playback.setCursor(navigation.cursor);},[navigation,playback]);
  useEffect(() => {
    const element=chartRef.current;
    if (!element) return;
    const update=()=>setChartWidth(element.clientWidth);
    update();
    if (typeof ResizeObserver==="undefined") return;
    const observer=new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  },[result,mode,pending]);
  useEffect(() => {
    try {setSettings(readSettings(localStorage.getItem(MOOD_STORAGE_KEY),initialSignature.current));} catch {setStorageWarning(true);}
    setReady(true);
  },[]);
  useEffect(() => {
    const scope=JSON.parse(configScope) as {shifts:number;names:string[]};
    setSettings(current => {
      const next=pruneSettings(current,scope.shifts,new Set(scope.names));
      return JSON.stringify(next)===JSON.stringify(current) ? current : next;
    });
  },[configScope,settings.cycles]);
  useEffect(() => {
    if (!ready) return;
    try {localStorage.setItem(MOOD_STORAGE_KEY,JSON.stringify({signature,settings}));} catch {setStorageWarning(true);}
  },[ready,signature,settings]);
  useEffect(() => {
    if (!ready) return;
    detailStore.set(null);
    const id=++requestId.current;
    const timer=setTimeout(() => {
      try {
        const next=new Worker(new URL("../../mood-simulation/worker.ts",import.meta.url),{type:"module"});
        worker.current=next;
        next.onmessage=(event: MessageEvent<MoodWorkerResponse>) => {
          if (id!==requestId.current || worker.current!==next) return;
          const response=event.data;
          if (response.type==="result" && response.id===id) {
            setPendingSkills(null);
            dispatchPlayback({type:"result",calculationKey,result:response.result});
            setSelected(current => response.result.names.includes(current) ? current : response.result.names[0] ?? "");
          } else if (response.type==="detail" && response.id===detailId.current) detailStore.set({name:response.name,time:response.time,rate:response.rate});
          else if (response.type==="error") {
            setPendingSkills(response.pendingMoodSkills ? {calculationKey,entries:response.pendingMoodSkills} : null);
            dispatchPlayback({type:"error",calculationKey,message:response.message});
          }
        };
        next.onerror=(event) => {
          // Terminating an obsolete worker can report aborted chunk loads later.
          if (id!==requestId.current || worker.current!==next) return;
          setPendingSkills(null);
          dispatchPlayback({type:"error",calculationKey,message:event.message || "Worker failed"});
        };
        next.postMessage({id,type:"simulate",input:JSON.parse(calculationKey)});
      } catch (cause) {setPendingSkills(null);dispatchPlayback({type:"error",calculationKey,message:String(cause)});}
    },250);
    return () => {
      clearTimeout(timer);
      if (worker.current) {worker.current.onmessage=null;worker.current.onerror=null;worker.current.terminate();worker.current=null;}
    };
  },[calculationKey,ready,detailStore,dispatchPlayback]);
  useEffect(() => {
    if (mode!=="simulation") dispatchPlayback({type:"pause"});
  },[mode,dispatchPlayback]);
  useLayoutEffect(() => {
    if (!playing || !result) return;
    const started=performance.now(),from=playback.getCursor();
    const timer=setInterval(() => {
      const next=Math.min(result.total,from+(performance.now()-started)/3600000*speed);
      playback.setCursor(next);
      if (next>=result.total) dispatchPlayback({type:"pause"});
    },100);
    return () => clearInterval(timer);
    // Cursor is advanced by this clock; restarting the interval per tick loses elapsed time.
  },[playing,speed,result,playback,dispatchPlayback]);
  const seriesByName=useMemo(() => {
    const map=new Map<string,MoodSeriesPoint[]>();
    for (const group of result?.series ?? []) for (const name of group.names) map.set(name,group.points);
    return map;
  },[result]);
  const segment=useSyncExternalStore(
    playback.subscribe,
    useCallback(() => result ? segmentAt(result,playback.getCursor()) : null,[result,playback]),
    () => null,
  );
  // Build every shift's rows once when the worker result arrives. Switching
  // shifts is then a map lookup instead of rebuilding MAA rows during playback.
  const rowsBySegment=useMemo(() => {
    const map=new Map<number,RoomRow[]>(), cache=new Map<string,RoomRow[]>(), rowCache=new Map<string,RoomRow>();
    const training=layout.rooms.find(r => r.kind==="training_room");
    const recycling=layout.rooms.find(r => r.kind==="recycle");
    for (const item of result?.segments ?? []) {
      const key=JSON.stringify([item.rooms,item.dormSlots,item.lockedDormSlots]);
      const cached=cache.get(key);
      if (cached) {map.set(item.start,cached);continue;}
      const s=draft.shifts[item.shift];
      if (!s) {map.set(item.start,[]);continue;}
      const snapshot={...draft,dormLocks:undefined,shifts:[{...s,rooms:Object.fromEntries(Object.entries({...item.rooms,...item.dormSlots}).map(([id,operators]) => [id,{operators,autofill:false}]))}]};
      const maa=manualScheduleToMaa(snapshot,layout,false);
      const occupants=training ? item.rooms[training.id] ?? [] : [];
      const trainingShift=training ? {trainee:occupants[0] ?? null,trainer:occupants[1] ?? null} : undefined;
      const built=addOperatorPresentations(withRecyclingRoom(planToRows(maa.plans[0],undefined,layout,trainingShift),recycling).map(row => {
        const slots=item.dormSlots?.[row.roomId];
        if (!slots) return row;
        return {...row,slotAssignments:slots.map(name => name ? {name,label:name} : undefined),lockedSlotIndices:item.lockedDormSlots?.[row.roomId]};
      }));
      const reused=built.map(row => {
        const rowKey=JSON.stringify(row), existing=rowCache.get(rowKey);
        if (existing) return existing;
        rowCache.set(rowKey,row);return row;
      });
      cache.set(key,reused);
      map.set(item.start,reused);
    }
    return map;
  },[result,draft,layout]);
  const rows=useMemo(() => segment ? rowsBySegment.get(segment.start) ?? [] : [],[segment,rowsBySegment]);
  const visibilityStores=useMemo(() => new Map((result?.segments ?? []).map(item => [item.start,new MoodVisibilityStore(false)])),[result]);
  useLayoutEffect(() => {
    for (const [start,visibility] of visibilityStores) visibility.setVisible(start===segment?.start);
  },[segment?.start,visibilityStores]);
  const roomName=useCallback((id: string) => {
    const row=rows.find(r => r.roomId===id);
    return row ? localizedRoomTitle(row.title,row.group,locale,gameCatalog) : id;
  },[rows,locale,gameCatalog]);
  const stats=useMemo(() => result && selected ? moodSummary(result,selected) : null,[result,selected]);
  const shiftStats=useMemo(() => result && selected ? shiftMoodSummaries(result,selected) : [],[result,selected]);
  const chart=seriesByName.get(selected) ?? [];
  const graphEvents=useMemo(() => result?.events.filter(e => e.kind!=="skipped" && (e.operator===selected || e.target===selected)) ?? [],[result,selected]);
  const selectedEvents=useMemo(() => result?.events.filter(e => e.operator===selected || e.target===selected) ?? [],[result,selected]);
  const currentRoom=useMemo(() => segment ? Object.entries(segment.rooms).find(([,names]) => names.includes(selected))?.[0] : null,[segment,selected]);
  const clock=useCallback((hours: number) => {
    const [h,m]=(draft.startTime || DEFAULT_MANUAL_SHIFT_START_TIME).split(":").map(Number),absolute=Math.round(hours*60)+(h ?? 0)*60+(m ?? 0);
    return `${Math.floor(absolute/1440)>0 ? `+${Math.floor(absolute/1440)}d `:""}${String(Math.floor(absolute/60)%24).padStart(2,"0")}:${String(absolute%60).padStart(2,"0")}`;
  },[draft.startTime]);
  const names=useMemo(() => result?.names ?? operbox.filter(o => o.own).map(o => o.name),[result,operbox]);
  const targetOptions=useMemo(() => names.filter(n => n!=="菲亚梅塔").map(n => ({value:n,label:name(n)})),[names,name]);
  const valid=Boolean(result && ready && navigation.status==="ready" && navigation.input.calculationKey===calculationKey);
  const total=valid && result ? result.total : draft.shifts.reduce((sum,shift) => sum+shift.durationHours,0)*settings.cycles;
  const replayBoards=useMemo(() => {
    if (mode!=="simulation" || !valid || !result) return [];
    return result.segments.map(({start,shift,cycle}) => ({
      start,
      board:renderBoard({rows:rowsBySegment.get(start) ?? [],shift,cycle,store:moodStore},visibilityStores.get(start)),
    }));
  },[mode,valid,result,renderBoard,rowsBySegment,moodStore,visibilityStores]);
  const cycles=useMemo(() => result?.cycleEnds ?? [], [result]);
  const stable=useMemo(() => cycles.length>=2 && Object.keys(cycles[cycles.length-1]!).every(n => Math.abs(cycles[cycles.length-1]![n]!-cycles[cycles.length-2]![n]!)<1e-9),[cycles]);
  const bottleneck=useMemo(() => result?.points.find(p => Object.values(p.moods).some(v => v===0)),[result]);
  const setTime=useCallback((time:number) => {
    if (!valid) return;
    if (mode!=="simulation") setMode("simulation");
    if (mode!=="simulation" || playing || navigation.awaitingShift) dispatchPlayback({type:"seek",time});
    else playback.setCursor(Math.max(0,Math.min(time,total)));
  },[valid,mode,setMode,playing,navigation.awaitingShift,dispatchPlayback,playback,total]);
  const togglePlay=useCallback(() => {if (!valid) return;dispatchPlayback({type:"toggle",fromEditor:mode!=="simulation"});setMode("simulation");},[valid,mode,setMode,dispatchPlayback]);
  const changeMode=(value:string) => {dispatchPlayback({type:value==="simulation" ? "enter" : "pause"});setMode(value);};
  const updateIdle=(key: string,enabled: boolean) => setSettings(s => ({...s,idle:{...s.idle,[key]:{enabled}}}));
  return <>{renderSummary?.({replay:mode==="simulation",shift:mode==="simulation" ? valid && segment ? segment.shift : null : activeShift})}
    <section className="min-w-0 space-y-5" aria-label={t("title")} data-mood-simulation>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <Tabs value={mode} onValueChange={value => changeMode(String(value))}>
        <TabsList aria-label={t("boardMode")}><TabsTrigger value="edit">{t("editMode")}</TabsTrigger><TabsTrigger value="simulation">{t("simulationMode")}</TabsTrigger>{onViewChange && <TabsTrigger value="poster">{rawText.text(rawLocale, "schedulePoster")}</TabsTrigger>}</TabsList>
      </Tabs>
    </div>
    <div hidden={mode!=="poster"}>{posterContent}</div>
    <div hidden={mode==="poster"} className="space-y-5">
    {mode==="edit" ? renderBoard(null) : valid && segment ? (
      <div className="grid">
        {replayBoards.map(({start,board}) => {
          const active=start===segment.start;
          return <div key={start} aria-hidden={!active} style={{gridArea:"1 / 1",visibility:active?"visible":"hidden",pointerEvents:active?"auto":"none"}}>
            {board}
          </div>;
        })}
      </div>
    ) : null}
    {/* Recalculation messages stay below the editor so its controls do not move under the pointer. */}
    {storageWarning && <p role="status" className="text-sm text-amber-700">{t("storageWarning")}</p>}
    {pending && <div role="status"><p className="text-sm text-muted-foreground">{t("calculating")}</p>{mode==="simulation" && <Skeleton className="mt-3 h-40 w-full"/>}</div>}
    {error && <p role="alert" className="rounded-md border border-destructive/40 p-3 text-sm text-destructive">{t("error",{message:pendingSkills?.calculationKey===calculationKey ? t("pendingSkills",{skills:pendingSkills.entries.map(entry => `${name(entry.name)} · ${localizedBuildingSkill(entry.skillId,locale,{name:entry.skillName,description:""},gameCatalog).name}`).join(", ")}) : error})}</p>}
    <MoodFrameWriter playback={playback} result={result} store={moodStore} selected={selected}/>
    <MoodDetailRequester playback={playback} result={result} selected={selected} pending={!valid || mode!=="simulation"} requestDetail={requestDetail}/>
    <MoodPlaybackToolbar playback={playback} total={total} valid={valid} settings={settings} setSettings={setSettings} playing={playing} togglePlay={togglePlay} setTime={setTime} speed={speed} setSpeed={setSpeed} clock={clock}/>
    <MoodTimelineSlider playback={playback} total={total} valid={valid} togglePlay={togglePlay} setTime={setTime}/>
    {mode==="simulation" && valid && result && segment && <div className="space-y-5">
      <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm text-muted-foreground">
        <span>{t("position",{cycle:segment.cycle+1,shift:segment.shift+1})}</span>
        <span>{cycles.length<2?t("needCycles"):stable?t("stable"):t("notStable")}</span>
        <span>{bottleneck?t("bottleneck",{time:clock(bottleneck.time),names:Object.entries(bottleneck.moods).filter(([,v]) => v===0).map(([n]) => name(n)).join("、")}):t("noRed")}</span>
      </div>
      <div className="grid min-w-0 gap-5 xl:grid-cols-[240px_minmax(0,1fr)]">
        <div className="min-w-0 space-y-2">
          <MoodOperatorList store={moodStore} names={names} selected={selected} onSelect={setSelected} name={name}/>
        </div>
        <div className="min-w-0 space-y-3" data-mood-detail>
          <div className="flex flex-wrap items-baseline justify-between gap-2"><h3 className="font-medium">{name(selected)} <span className="font-number text-2xl"><MoodSelectedValue store={moodStore} name={selected}/></span><span className="text-sm text-muted-foreground"> / 24</span></h3><span className="text-sm text-muted-foreground">{currentRoom?roomName(currentRoom):t("unassigned")}</span></div>
          <div className="relative" ref={chartRef}>
            <MoodChart chart={chart} total={total} clock={clock} red={stats?.red} segments={result.segments} events={graphEvents} moodLabel={t("mood")}/>
            <MoodCursorOverlay playback={playback} width={chartWidth} total={total}/>
          </div>
          {stats && <p className="text-sm text-muted-foreground">{t("summary",{start:24,end:round(stats.end),min:round(stats.min),minTime:clock(stats.minTime),max:round(stats.max),maxTime:clock(stats.maxTime),red:round(stats.red.reduce((s,[a,b]) => s+b-a,0))})}</p>}
          <MoodShiftStats stats={shiftStats}/>
          <MoodDetailPanel store={detailStore} selected={selected} name={name}/>
          <MoodEventsList events={selectedEvents} name={name} roomName={roomName} clock={clock}/>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">{t("assumptions")}{result.warnings.length>0 && t("missingTraining",{names:result.warnings.map(name).join("、")})}</p>
    </div>}
    </div>
    {settingsOpen && <Dialog open={settingsOpen} onOpenChange={onSettingsOpenChange}><DialogContent className="max-h-[90svh] w-[calc(100vw-2rem)] max-w-[calc(100vw-2rem)] grid-rows-[auto_minmax(0,1fr)] sm:max-w-[min(960px,calc(100vw-3rem))]"><DialogHeader><DialogTitle>{t("settings")}</DialogTitle><DialogDescription>{t("settingsDescription")}</DialogDescription></DialogHeader><ScrollArea><DialogBody className="space-y-6">
      <fieldset className="space-y-3"><legend className="font-medium">{t("fiammetta")}</legend>
        <div className="flex min-h-11 items-center justify-between gap-4"><Label htmlFor={`${controlId}-fiammetta`} className="leading-5">{t("fiammettaEnabled")}</Label><Switch id={`${controlId}-fiammetta`} checked={fiammettaEnabled} onCheckedChange={onFiammettaEnabledChange}/></div>
        <p className="text-xs text-muted-foreground">{t("simulationOnly")}</p>
        {draft.shifts.map((s,i) => {
          const rule=resolveFiammettaRule(settings.fiammetta[i], s.fiammettaTarget);
          const update=(patch: Partial<FiammettaRule>) => setSettings(current => ({
            ...current, fiammetta: {...current.fiammetta, [i]: {...(current.fiammetta[i] ?? {mode:"specified"}), ...patch}},
          }));
          return <div key={i} className="space-y-3 rounded-lg border p-3">
            <div className="flex min-h-9 items-center justify-between gap-4"><Label htmlFor={`${controlId}-shift-${i}`}>{t("shift",{n:i+1})}</Label><Switch id={`${controlId}-shift-${i}`} checked={rule.enabled} disabled={rule.mode==="specified" && !s.fiammettaTarget} onCheckedChange={enabled => update({enabled})}/></div>
            <div className="flex flex-wrap gap-3">
            <MoodSelect label={t("targetMode",{n:i+1})} value={rule.mode} onChange={value => update({mode:value as typeof rule.mode})} options={[{value:"specified",label:t("specified")},{value:"previous",label:t("previous")},{value:"auto",label:t("autoTarget")}]}/>
            {rule.mode==="specified" && <MoodSelect label={t("target",{n:i+1})} value={s.fiammettaTarget ?? ""} onChange={value => onTargetChange(i,value || null)} options={[{value:"",label:t("noNamedTarget")},...targetOptions]}/>}
            </div>
          </div>;
        })}
      </fieldset>
      <fieldset className="space-y-3"><legend className="font-medium">{t("idle")}</legend>
        <div className="flex min-h-11 items-center justify-between gap-4"><Label htmlFor={`${controlId}-idle`} className="leading-5">{t("idleEnabled")}</Label><Switch id={`${controlId}-idle`} checked={settings.idleEnabled} onCheckedChange={idleEnabled => setSettings(s => ({...s,idleEnabled}))}/></div>
        <p className="text-xs text-muted-foreground">{t("idleRules")}</p>
        {pending && <p role="status" className="text-sm text-muted-foreground">{t("calculating")}</p>}
        <Accordion multiple value={idleExpanded} onValueChange={values => setIdleExpanded(values.map(String))}>
        {!pending && settings.idleEnabled && result?.segments.map(s => {
          const candidates=result.idleCandidates.filter(c => c.cycle===s.cycle && c.shift===s.shift);
          if (!candidates.length) return null;
          return <AccordionItem key={s.start} value={String(s.start)}><AccordionTrigger>{t("position",{cycle:s.cycle+1,shift:s.shift+1})} · {candidates.length}</AccordionTrigger><AccordionPanel className="space-y-3 p-3">
            <div className="flex gap-2"><Button variant="outline" size="sm" onClick={() => setSettings(current => ({...current,idle:{...current.idle,...Object.fromEntries(candidates.map(c => [`${c.cycle}:${c.shift}:${c.operator}`,{...current.idle[`${c.cycle}:${c.shift}:${c.operator}`],enabled:true}]))}}))}>{t("all")}</Button><Button variant="outline" size="sm" onClick={() => setSettings(current => ({...current,idle:{...current.idle,...Object.fromEntries(candidates.map(c => [`${c.cycle}:${c.shift}:${c.operator}`,{...current.idle[`${c.cycle}:${c.shift}:${c.operator}`],enabled:false}]))}}))}>{t("none")}</Button></div>
            {candidates.map(c => {
              const key=`${c.cycle}:${c.shift}:${c.operator}`,rule=settings.idle[key] ?? {enabled:true};
              return <div key={key} className="space-y-2 border-t pt-3"><div className="flex min-h-9 items-center justify-between gap-4"><Label htmlFor={`${controlId}-idle-${key}`}>{name(c.operator)} <span className="font-number text-muted-foreground">{round(c.mood)}</span></Label><Switch id={`${controlId}-idle-${key}`} checked={rule.enabled} onCheckedChange={enabled => updateIdle(key,enabled)}/></div>
              </div>;
            })}
          </AccordionPanel></AccordionItem>;
        })}
        </Accordion>
        {!pending && !result?.idleCandidates.length && <p className="text-sm text-muted-foreground">{t("noIdle")}</p>}
      </fieldset>
    </DialogBody></ScrollArea></DialogContent></Dialog>}
  </section></>;
}
