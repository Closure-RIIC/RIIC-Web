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
import {
  buildManualEditorRows,
  dormSlotLocksAt,
  isDormOperatorLocked,
  manualRoomCapacity,
  parseDormLock,
  type ManualScheduleDraft,
} from "@/manual-schedule";
import { DEFAULT_MANUAL_SHIFT_START_TIME } from "@/manual-schedule-config";
import type { RoomRow } from "@/schedule";
import { addOperatorPresentations } from "@/schedule-presentation";
import { localizedBuildingSkill, localizedOperatorName, localizedRoomTitle } from "@/i18n/game-data";
import { useGameCatalog } from "@/i18n/game-data-client";
import { OPERATOR_CATALOG } from "@/operatorPortraits";
import { ApiClientError, simulateMood } from "@/api";
import type { MoodSimulateRequest } from "@riic/contracts/solver-http";
import type { MoodSimulateV2Response } from "@riic/arknights-domain/mood-v2-contract";
import {
  createMoodPlayback,
  moodPlaybackInput,
  moodPlaybackReducer,
  type MoodPlaybackAction,
  type MoodPlaybackState,
} from "@/mood-simulation/playback";
import { MOOD_STORAGE_KEY, pruneSettings, readSettings, resolveFiammettaRule } from "@/mood-simulation/settings";
import { defaultMoodSettings, type FiammettaRule, type MoodSettings, type MoodSimulationInput } from "@/mood-simulation/types";
import {
  MoodDetailStore,
  MoodPlaybackStore,
  MoodViewStore,
  MoodVisibilityStore,
  activeMoodFrame,
  buildMoodSimulateRequest,
  chartSeriesFromV2,
  createMoodSimulationSchedulerState,
  detailAtBackend,
  findBottleneckFromV2,
  isCycleStableFromV2,
  moodSummaryFromV2,
  scheduleMoodSimulationRequest,
  segmentAtBackend,
  shiftMoodSummariesFromV2,
  useMood,
  useMoodCursor,
  useMoodDetail,
  type AdaptedMoodEvent,
  type AdaptedMoodSimulation,
} from "@/mood-view-store";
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
const KNOWN_OPERATOR_NAMES = new Set(OPERATOR_CATALOG.map((op) => op.name));

function reducePlaybackAtCursor(
  state: MoodPlaybackState<AdaptedMoodSimulation>,
  update: { action: MoodPlaybackAction<AdaptedMoodSimulation>; cursor: number },
) {
  return moodPlaybackReducer(state, update.action, update.cursor);
}

const MoodAwareOperatorButton = memo(function MoodAwareOperatorButton({store,operator,label,selected,onSelect}: {
  store:MoodViewStore;operator:string;label:string;selected:boolean;onSelect:(name:string) => void;
}) {
  const readout=useRef<HTMLSpanElement>(null);
  const initialMood=store.getMood(operator);
  useLayoutEffect(() => {
    const element=readout.current;
    if (!element) return;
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
  const lineRef=useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element=lineRef.current;
    if (!element || width<=0 || total<=0) return;
    const update=() => {
      const cursor=playback.getCursor();
      const offset=(Math.max(0,Math.min(cursor,total))/total)*Math.max(0,width-42);
      const nextTransform=`translateX(${offset}px)`;
      if (element.style.transform!==nextTransform) element.style.transform=nextTransform;
    };
    update();
    return playback.subscribe(update);
  },[playback,width,total]);
  if (width<=0 || total<=0) return null;
  const initialOffset=(Math.max(0,Math.min(playback.getCursor(),total))/total)*Math.max(0,width-42);
  return <div ref={lineRef} aria-hidden className="pointer-events-none absolute w-[1.5px]" style={{left:30,transform:`translateX(${initialOffset}px)`,top:12,bottom:30,backgroundColor:"var(--foreground)"}}/>;
});

const MoodFrameWriter = function MoodFrameWriter({playback,result,store,selected}: {
  playback:MoodPlaybackStore; result:AdaptedMoodSimulation|null; store:MoodViewStore;
  selected:string;
}) {
  useEffect(() => {
    const update=() => {
      store.setFrame(result ? activeMoodFrame(result,playback.getCursor()) : {},selected);
    };
    update();
    return playback.subscribe(update);
  },[playback,result,store,selected]);
  return null;
};

const MoodDetailRequester = function MoodDetailRequester({playback,result,selected,detailStore}: {
  playback:MoodPlaybackStore; result:AdaptedMoodSimulation|null; selected:string;
  detailStore:MoodDetailStore;
}) {
  useEffect(() => {
    if (!result || !selected) return;
    let last="";
    const update=() => {
      const cursor=playback.getCursor();
      const key=`${selected}:${cursor}:${result.inputVersion}`;
      if (key===last) return;
      last=key;
      detailStore.set({name:selected,time:cursor,rate:detailAtBackend(result,cursor,selected)});
    };
    update();
    return playback.subscribe(update);
  },[playback,result,selected,detailStore]);
  return null;
};

const MoodCurrentTime = memo(function MoodCurrentTime({playback,clock,total}: {playback:MoodPlaybackStore;clock:(hours:number) => string;total:number}) {
  const cursor=useMoodCursor(playback);
  return <output className="ml-auto font-number text-sm" data-mood-time={cursor}>{clock(cursor)} / {clock(total)}</output>;
});

const MoodPlaybackToolbar = memo(function MoodPlaybackToolbar({total,valid,playDisabled,settings,minCycles,setSettings,playing,togglePlay,setTime,speed,setSpeed,playback,clock}: {
  playback:MoodPlaybackStore; total:number; valid:boolean; playDisabled:boolean; settings:MoodSettings; minCycles:number;
  setSettings:(updater:(current:MoodSettings) => MoodSettings) => void; playing:boolean; togglePlay:() => void;
  setTime:(time:number) => void; speed:number; setSpeed:(speed:number) => void; clock:(hours:number) => string;
}) {
  const t=useTranslations("MoodSimulation");
  const cycleOptions=useMemo(
    () => [1,2,3,4,5,6,7].filter(n => n>=minCycles).map(n => ({value:String(n),label:String(n)})),
    [minCycles],
  );
  return <div className="flex flex-wrap items-center gap-2" data-mood-playback-controls>
    <div className="flex items-center gap-2 text-sm"><span>{t("cycles")}</span><MoodSelect label={t("cycles")} className="w-20" value={String(Math.max(minCycles,settings.cycles))} onChange={value => setSettings(current => ({...current,cycles:Math.max(minCycles,Number(value))}))} options={cycleOptions}/></div>
    <Button disabled={playDisabled} onClick={togglePlay}>{playing?<Pause/>:<Play/>}{playing?t("pause"):t("play")}</Button>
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
        const current=Number.isFinite(e.currentTarget.valueAsNumber) ? e.currentTarget.valueAsNumber : playback.getCursor();
        const time=Math.max(0,Math.min(total,current+(e.key==="ArrowRight"?.25:-.25)));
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
      {stats.map(s => <tr key={`${s.cycle}:${s.shift}`}><td className="py-1">{t("position",{cycle:s.cycle+1,shift:s.shift+1})}</td><td className="font-number">{round(s.min)}</td><td className="font-number">{round(s.meanNet)}</td></tr>)}
    </tbody></table></ScrollArea>
  </details>;
});

const MoodEventsList = memo(function MoodEventsList({events,name,roomName,clock}: {
  events:AdaptedMoodEvent[];
  name:(operator:string) => string;
  roomName:(room:string) => string;
  clock:(hours:number) => string;
}) {
  const t=useTranslations("MoodSimulation");
  function eventKind(value: string) {
    switch (value) {
      case "entry": return t("entry");
      case "idle": return t("idle");
      case "skipped": return t("skipped");
      case "shift_change": return t("shift_change");
      case "mood_zero": return t("mood_zero");
      case "mood_full": return t("mood_full");
      default: return value;
    }
  }
  function eventReason(value: string) {
    switch (value) {
      case "entry_target_missing": return t("entry_target_missing");
      case "dorm_unavailable": return t("dorm_unavailable");
      case "no_candidate": return t("no_candidate");
      case "target_not_higher": return t("target_not_higher");
      default: return value;
    }
  }
  return <details><summary className="cursor-pointer text-sm text-muted-foreground">{t("events")}</summary><ScrollArea className="mt-2 max-h-48"><ul className="space-y-1 text-sm">{events.map((e,i) => <li key={i}><span className="font-number">{clock(e.time)}</span> · {eventKind(e.kind)} · {name(e.operator)}{e.target?` → ${name(e.target)}`:""}{e.room?` · ${roomName(e.room)}`:""}{e.reason?` · ${eventReason(e.reason)}`:""}</li>)}</ul></ScrollArea></details>;
});

const MoodChart = memo(function MoodChart({chart,total,clock,red,segments,events,moodLabel}: {
  chart: {time:number;mood:number}[];
  total: number;
  clock: (hours: number) => string;
  red?: [number,number][];
  segments: AdaptedMoodSimulation["segments"];
  events: AdaptedMoodEvent[];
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

export type MoodBoardState = {rows:RoomRow[];shift:number;cycle:number;store:MoodViewStore;selected:string;onSelect:(name:string) => void};
export default function MoodSimulationPanel({
  layout,
  operbox,
  draft,
  fiammettaEnabled,
  onFiammettaEnabledChange,
  onTargetChange,
  renderBoard,
  settingsOpen,
  onSettingsOpenChange,
  view,
  onViewChange,
  posterContent,
  authenticated,
  authPending,
  onRequireWebsiteAccount,
  isOffline,
  persistSettings = true,
  simulateRunner,
  cycles: cyclesProp,
  minCycles = 1,
  onCyclesChange,
  renderSummary,
  onReplayShiftChange,
}: {
  layout: BaseBlueprint; operbox: OperBoxEntry[]; draft: ManualScheduleDraft; fiammettaEnabled: boolean;
  onFiammettaEnabledChange: (enabled: boolean) => void;
  onTargetChange: (shift: number,target: string | null) => void;
  renderBoard: (simulation: MoodBoardState | null, visibility?: MoodVisibilityStore) => ReactNode;
  view?: string;
  onViewChange?: (value: string) => void;
  posterContent?: ReactNode;
  settingsOpen:boolean;
  onSettingsOpenChange:(open:boolean) => void;
  authenticated?: boolean;
  authPending?: boolean;
  onRequireWebsiteAccount?: () => void;
  isOffline?: boolean;
  persistSettings?: boolean;
  simulateRunner?: (payload: MoodSimulateRequest, options?: { signal?: AbortSignal }) => Promise<MoodSimulateV2Response>;
  cycles?: number;
  minCycles?: number;
  onCyclesChange?: (cycles: number) => void;
  renderSummary?: (state: { replay: boolean; shift: number | null }) => ReactNode;
  onReplayShiftChange?: (state: { replay: boolean; shift: number | null }) => void;
}) {
  const rawLocale = useRawLocale();
  const t=useTranslations("MoodSimulation"),locale=useLocale(),gameCatalog=useGameCatalog();
  const controlId=useId();
  const chartRef=useRef<HTMLDivElement|null>(null);
  const [chartWidth,setChartWidth]=useState(0);
  const [idleExpanded,setIdleExpanded]=useState<string[]>([]);
  const name=useCallback((n: string) => localizedOperatorName(n,locale,gameCatalog),[locale,gameCatalog]);
  const signature=useMemo(() => JSON.stringify(draft.shifts.map(s => s.rooms)),[draft.shifts]);
  const minimumCycles=Math.max(1,minCycles);
  const [settings,setSettings]=useState<MoodSettings>(() => {
    const initial = defaultMoodSettings();
    return {
      ...initial,
      cycles: cyclesProp !== undefined ? Math.max(minimumCycles, cyclesProp) : Math.max(minimumCycles, initial.cycles),
    };
  });
  const [ready,setReady]=useState(false);
  const [localMode,setLocalMode]=useState("edit");
  const mode=view ?? localMode;
  const shouldSimulate=mode!=="poster" && (mode==="simulation" || settingsOpen);
  const [storageWarning,setStorageWarning]=useState(false);
  const [speed,setSpeed]=useState(1);
  const [selected,setSelected]=useState("");
  const [playback]=useState(() => new MoodPlaybackStore());
  const [moodStore]=useState(() => new MoodViewStore(setSelected));
  const [detailStore]=useState(() => new MoodDetailStore());
  const schedulerState=useRef(createMoodSimulationSchedulerState());
  const initialSignature=useRef(signature);
  const configScope=useMemo(() => JSON.stringify({shifts:draft.shifts.length,names:[...new Set([...operbox.filter(o => o.own).map(o => o.name),...draft.shifts.flatMap(s => Object.values(s.rooms).flatMap(r => r.operators.filter(Boolean)))])],rooms:layout.rooms.filter(r => r.kind==="dormitory").map(r => r.id)}),[draft.shifts,operbox,layout.rooms]);
  useEffect(() => {
    if (persistSettings) {
      try {setSettings(readSettings(localStorage.getItem(MOOD_STORAGE_KEY),initialSignature.current));} catch {setStorageWarning(true);}
    }
    setReady(true);
  },[persistSettings]);
  const lastSyncedCyclesProp=useRef<number|undefined>(cyclesProp);
  useEffect(() => {
    if (!ready || cyclesProp===undefined) return;
    const clamped=Math.max(minimumCycles,cyclesProp);
    if (lastSyncedCyclesProp.current!==clamped) {
      lastSyncedCyclesProp.current=clamped;
      setSettings(current => (current.cycles===clamped ? current : {...current,cycles:clamped}));
    }
  },[cyclesProp,minimumCycles,ready]);
  useEffect(() => {
    const scope=JSON.parse(configScope) as {shifts:number;names:string[];rooms:string[]};
    setSettings(current => {
      const next=pruneSettings(current,scope.shifts,new Set(scope.names),new Set(scope.rooms));
      return JSON.stringify(next)===JSON.stringify(current) ? current : next;
    });
  },[configScope,settings.cycles]);
  useEffect(() => {
    if (!ready || !persistSettings) return;
    try {localStorage.setItem(MOOD_STORAGE_KEY,JSON.stringify({signature,settings}));} catch {setStorageWarning(true);}
  },[persistSettings,ready,signature,settings]);
  useEffect(() => {
    if (!ready) return;
    onCyclesChange?.(Math.max(minimumCycles,settings.cycles));
  },[minimumCycles,onCyclesChange,ready,settings.cycles]);
  const effectiveSettings=useMemo(() => {
    const targetCycles=cyclesProp!==undefined ? Math.max(minimumCycles,cyclesProp) : Math.max(minimumCycles,settings.cycles);
    return targetCycles===settings.cycles ? settings : {...settings,cycles:targetCycles};
  },[cyclesProp,minimumCycles,settings]);
  const input=useMemo<MoodSimulationInput>(() => ({layout,operbox,draft,settings:effectiveSettings,fiammettaEnabled}),[layout,operbox,draft,effectiveSettings,fiammettaEnabled]);
  const inputRef=useRef(input);
  useLayoutEffect(() => {
    inputRef.current=input;
  },[input]);
  const navigationInput=useMemo(() => moodPlaybackInput(input),[input]);
  const [navigation,dispatchNavigation]=useReducer(
    reducePlaybackAtCursor,navigationInput,input => createMoodPlayback(input,{deferred:true}),
  );
  const dispatch=useCallback((action: MoodPlaybackAction<AdaptedMoodSimulation>) => {
    dispatchNavigation({action,cursor:playback.getCursor()});
  },[playback]);
  const previousNavigationInput=useRef(navigationInput);
  useLayoutEffect(() => {
    if (previousNavigationInput.current===navigationInput) return;
    previousNavigationInput.current=navigationInput;
    dispatch({type:"input",input:navigationInput,deferred:!shouldSimulate});
  },[dispatch,navigationInput,shouldSimulate]);
  useLayoutEffect(() => {
    playback.setCursor(navigation.cursor);
  },[navigation.cursor,playback]);
  const result=navigation.result;
  const error=navigation.error;
  const blockedReason=navigation.blockedReason;
  const authRequired=blockedReason==="auth";
  const pending=shouldSimulate && navigation.status==="pending";
  const playing=navigation.playing;
  const setMode=useCallback((value: string) => {
    setLocalMode(value);
    onViewChange?.(value);
    dispatch({type:value==="simulation" ? "enter" : "pause"});
  },[dispatch,onViewChange]);
  const togglePlay=useCallback(() => {
    const fromEditor=mode==="edit";
    dispatch({type:"toggle",fromEditor});
    if (fromEditor) {
      setLocalMode("simulation");
      onViewChange?.("simulation");
    }
  },[dispatch,mode,onViewChange]);
  const setTime=useCallback((time: number) => {
    playback.setCursor(time);
    dispatch({type:"seek",time});
    if (mode==="edit") {
      setLocalMode("simulation");
      onViewChange?.("simulation");
    }
  },[dispatch,mode,onViewChange,playback]);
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
  const fallbackTotal=useMemo(() => draft.shifts.reduce((sum,shift) => sum + shift.durationHours, 0) * effectiveSettings.cycles,[draft.shifts,effectiveSettings.cycles]);
  const runner=simulateRunner ?? simulateMood;
  const activeCalculationKey=navigationInput.calculationKey;
  const currentNavigation=useRef(navigation);
  useLayoutEffect(() => { currentNavigation.current=navigation; },[navigation]);
  useLayoutEffect(() => {
    if (!shouldSimulate || authPending) {
      dispatch({type:"idle",clearAuthBlock:authenticated===true});
      return;
    }
    if (!ready) return;
    const {resultCalculationKey,status}=currentNavigation.current;
    if (authenticated!==false && resultCalculationKey===activeCalculationKey && status!=="error") {
      if (status!=="ready") dispatch({type:"reuse",calculationKey:activeCalculationKey});
      return;
    }
    const currentInput=inputRef.current;
    return scheduleMoodSimulationRequest({
      state:schedulerState.current,
      authenticated,
      isOffline,
      debounceMs:250,
      buildPayload:(inputVersion) => buildMoodSimulateRequest({...currentInput,inputVersion}),
      runner,
      onStart:() => dispatch({type:"start",calculationKey:activeCalculationKey}),
      onResult:(adapted) => {
        detailStore.set(null);
        dispatch({type:"result",calculationKey:activeCalculationKey,result:adapted});
        setSelected(current => adapted.names.includes(current) ? current : adapted.names[0] ?? "");
      },
      onBlocked:(reason) => {
        dispatch({type:"blocked",calculationKey:activeCalculationKey,reason});
      },
      onError:(cause) => {
        dispatch({type:"error",calculationKey:activeCalculationKey,message:cause instanceof Error ? cause.message : String(cause)});
      },
      isAuthError:(cause) => cause instanceof ApiClientError && cause.code==="AIC-AUTH-2008",
      isOfflineError:(cause) => cause instanceof ApiClientError && cause.isNetworkError===true,
    });
  },[activeCalculationKey,authenticated,authPending,detailStore,dispatch,isOffline,ready,runner,shouldSimulate]);
  useEffect(() => {
    if (!playing || !result) return;
    const activeCalculationKey=navigationInput.calculationKey;
    const started=performance.now(),from=playback.getCursor();
    const timer=setInterval(() => {
      const next=Math.min(result.total,from+(performance.now()-started)/3600000*speed);
      playback.setCursor(next);
      if (next>=result.total) dispatch({type:"tick",calculationKey:activeCalculationKey,time:next});
    },100);
    return () => clearInterval(timer);
    // Cursor is advanced by this clock; restarting the interval per tick loses elapsed time.
  },[dispatch,navigationInput.calculationKey,playing,speed,result,playback]);
  const segment=useSyncExternalStore(
    playback.subscribe,
    useCallback(() => result ? segmentAtBackend(result,playback.getCursor()) : null,[result,playback]),
    () => null,
  );
  // Build every shift's rows once when the worker result arrives. Switching
  // shifts is then a map lookup instead of rebuilding MAA rows during playback.
  const rowsBySegment=useMemo(() => {
    const map=new Map<number,RoomRow[]>(), cache=new Map<string,RoomRow[]>(), rowCache=new Map<string,RoomRow>();
    const dormRooms=new Map(layout.rooms.filter(r => r.kind==="dormitory").map(r => [r.id, r]));
    for (const item of result?.segments ?? []) {
      const shiftSlotLocks=dormSlotLocksAt(draft, item.shift, item.cycle);
      const shiftLockSignature=shiftSlotLocks.map(lock => `${lock.roomId}:${lock.slotIndex}:${lock.operator ?? ""}`).join("|");
      const key=`${item.cycle}:${item.shift}:${JSON.stringify(item.rooms)}:${shiftLockSignature}:${(draft.dormLocks ?? []).join("|")}`;
      const cached=cache.get(key);
      if (cached) {map.set(item.start,cached);continue;}
      const s=draft.shifts[item.shift];
      if (!s) {map.set(item.start,[]);continue;}
      const roomEntries: Record<string, { operators: Array<string | null>; autofill: boolean }> = {};
      const lockedIndicesByRoom = new Map<string, number[]>();
      const roomIds = new Set([...Object.keys(item.rooms), ...shiftSlotLocks.map(lock => lock.roomId)]);
      for (const id of roomIds) {
        const operators = item.rooms[id] ?? [];
        const dormRoom = dormRooms.get(id);
        if (!dormRoom) {
          roomEntries[id] = { operators, autofill: false };
          continue;
        }
        const capacity = manualRoomCapacity(dormRoom);
        const slots = Array<string | null>(capacity).fill(null);
        const remaining = operators.filter(Boolean);
        const roomLocks = shiftSlotLocks.filter(lock => lock.roomId === id);
        const reservedEmptySlots = new Set<number>();
        const lockedIndices = new Set<number>();
        for (const lock of roomLocks) {
          if (lock.slotIndex < 0 || lock.slotIndex >= capacity) continue;
          lockedIndices.add(lock.slotIndex);
          if (lock.operator) {
            const matchIdx = remaining.indexOf(lock.operator);
            if (matchIdx >= 0) {
              slots[lock.slotIndex] = lock.operator;
              remaining.splice(matchIdx, 1);
            }
          } else {
            reservedEmptySlots.add(lock.slotIndex);
          }
        }
        const draftOperators = s.rooms[id]?.operators ?? [];
        for (let idx = 0; idx < capacity; idx++) {
          if (slots[idx] !== null || reservedEmptySlots.has(idx)) continue;
          const draftOp = draftOperators[idx];
          if (!draftOp) continue;
          const matchIdx = remaining.indexOf(draftOp);
          if (matchIdx >= 0) {
            slots[idx] = draftOp;
            remaining.splice(matchIdx, 1);
          }
        }
        for (const op of remaining) {
          const emptyIdx = slots.findIndex((entry, idx) => entry === null && !reservedEmptySlots.has(idx));
          if (emptyIdx >= 0) {
            slots[emptyIdx] = op;
          } else {
            const fallbackIdx = slots.findIndex(entry => entry === null);
            if (fallbackIdx >= 0) slots[fallbackIdx] = op;
            else slots.push(op);
          }
        }
        for (let idx = 0; idx < slots.length; idx++) {
          const op = slots[idx];
          if (op && isDormOperatorLocked(draft, item.shift, op, item.cycle)) {
            lockedIndices.add(idx);
          }
        }
        roomEntries[id] = { operators: slots, autofill: false };
        if (lockedIndices.size > 0) {
          lockedIndicesByRoom.set(id, [...lockedIndices].sort((a, b) => a - b));
        }
      }
      const snapshot={...draft,dormLocks:undefined,dormSlotLocks:undefined,shifts:[{...s,rooms:roomEntries}]};
      const built=addOperatorPresentations(buildManualEditorRows({layout,draft:snapshot,activeShift:0})).map(row => {
        const lockedSlotIndices = lockedIndicesByRoom.get(row.roomId);
        return lockedSlotIndices?.length ? {...row, lockedSlotIndices} : row;
      });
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
  const shiftLayers=useMemo(() => {
    const seen=new Set<string>();
    const layers:Array<{key:string;cycle:number;shift:number;firstStart:number}>=[];
    for (const item of result?.segments ?? []) {
      const key=`${item.cycle}:${item.shift}`;
      if (seen.has(key)) continue;
      seen.add(key);
      layers.push({key,cycle:item.cycle,shift:item.shift,firstStart:item.start});
    }
    return layers;
  },[result]);
  const visibilityStores=useMemo(() => new Map(shiftLayers.map(layer => [layer.key,new MoodVisibilityStore(false)])),[shiftLayers]);
  const visibilityFor=useCallback((key:string) => visibilityStores.get(key)!, [visibilityStores]);
  useLayoutEffect(() => {
    const activeKey=segment ? `${segment.cycle}:${segment.shift}` : "";
    for (const layer of shiftLayers) visibilityFor(layer.key).setVisible(layer.key===activeKey);
  },[segment,shiftLayers,visibilityFor]);
  const roomName=useCallback((id: string) => {
    const row=rows.find(r => r.roomId===id);
    return row ? localizedRoomTitle(row.title,row.group,locale,gameCatalog) : id;
  },[rows,locale,gameCatalog]);
  const stats=useMemo(() => result && selected ? moodSummaryFromV2(result,selected) : null,[result,selected]);
  const shiftStats=useMemo(() => result && selected ? shiftMoodSummariesFromV2(result,selected) : [],[result,selected]);
  const chart=useMemo(() => result && selected ? chartSeriesFromV2(result,selected) : [],[result,selected]);
  const graphEvents=useMemo(() => result?.events.filter(e => e.kind!=="skipped" && (e.operator===selected || e.target===selected)) ?? [],[result,selected]);
  const selectedEvents=useMemo(() => result?.events.filter(e => e.operator===selected || e.target===selected) ?? [],[result,selected]);
  const currentRoom=useMemo(() => segment ? Object.entries(segment.rooms).find(([,names]) => names.includes(selected))?.[0] : null,[segment,selected]);
  const clock=useCallback((hours: number) => {
    const [h,m]=(draft.startTime || DEFAULT_MANUAL_SHIFT_START_TIME).split(":").map(Number),absolute=Math.round(hours*60)+(h ?? 0)*60+(m ?? 0);
    return `${Math.floor(absolute/1440)>0 ? `+${Math.floor(absolute/1440)}d `:""}${String(Math.floor(absolute/60)%24).padStart(2,"0")}:${String(absolute%60).padStart(2,"0")}`;
  },[draft.startTime]);
  const names=useMemo(() => result?.names ?? operbox.filter(o => o.own).map(o => o.name),[result,operbox]);
  const targetOptions=useMemo(() => names.filter(n => n!=="菲亚梅塔").map(n => ({value:n,label:name(n)})),[names,name]);
  const canInspectExisting=Boolean(result && blockedReason!=="auth");
  const replayState=useMemo(() => ({
    replay: mode==="simulation",
    shift: mode==="simulation" && canInspectExisting && segment ? segment.shift : null,
  }),[canInspectExisting,mode,segment]);
  useEffect(() => {
    onReplayShiftChange?.(replayState);
  },[onReplayShiftChange,replayState]);
  const cycles=useMemo(() => result?.cycleEnds ?? [], [result]);
  const stable=useMemo(() => result && isCycleStableFromV2(result),[result]);
  const bottleneck=useMemo(() => result && findBottleneckFromV2(result),[result]);
  const formatEffectiveDormLock=useCallback((lock: string) => {
    const parsed=parseDormLock(lock);
    if (!parsed) return lock;
    const operatorLabel=name(parsed.operator);
    if (parsed.shiftIndex===null) return `${t("dormLockAllShifts")} · ${operatorLabel}`;
    if (parsed.cycle!==null) return `${t("dormLockPosition",{cycle:parsed.cycle+1,shift:parsed.shiftIndex+1})} · ${operatorLabel}`;
    return `${t("dormLockShiftOnly",{shift:parsed.shiftIndex+1})} · ${operatorLabel}`;
  },[name,t]);
  const sortedKnownOperatorNames=useMemo(() => [...KNOWN_OPERATOR_NAMES].sort((a,b) => b.length-a.length),[]);
  const localizeWarning=useCallback((warning: string) => {
    if (locale==="zh-CN") return warning;
    let out=warning;
    for (const opName of sortedKnownOperatorNames) {
      if (!out.includes(opName)) continue;
      const localized=name(opName);
      if (localized!==opName) out=out.split(opName).join(localized);
    }
    return out;
  },[locale,name,sortedKnownOperatorNames]);
  const knownOperboxNames=useMemo(() => new Set(operbox.map(o => o.name)),[operbox]);
  const missingTrainingWarnings=useMemo(
    () => (result?.warnings ?? []).filter(w => KNOWN_OPERATOR_NAMES.has(w) || knownOperboxNames.has(w)),
    [result,knownOperboxNames],
  );
  const otherWarnings=useMemo(
    () => (result?.warnings ?? []).filter(w => !KNOWN_OPERATOR_NAMES.has(w) && !knownOperboxNames.has(w)).map(localizeWarning),
    [result,knownOperboxNames,localizeWarning],
  );
  const updateIdle=(key: string,value: {enabled: boolean;target?: string;dorm?: string}) => setSettings(s => ({...s,idle:{...s.idle,[key]:value}}));
  return <section className="min-w-0 space-y-5" aria-label={t("title")} data-mood-simulation>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <Tabs value={mode} onValueChange={value => setMode(String(value))}>
        <TabsList aria-label={t("boardMode")}><TabsTrigger value="edit">{t("editMode")}</TabsTrigger><TabsTrigger value="simulation">{t("simulationMode")}</TabsTrigger>{onViewChange && <TabsTrigger value="poster">{rawText.text(rawLocale, "schedulePoster")}</TabsTrigger>}</TabsList>
      </Tabs>
    </div>
    <div hidden={mode!=="poster"}>{posterContent}</div>
    <div hidden={mode==="poster"} className="space-y-5">
    {renderSummary?.(replayState)}
    {mode==="edit" ? renderBoard(null) : canInspectExisting && segment ? (
      <div>
        {shiftLayers.map(layer => {
          const active=segment.cycle===layer.cycle && segment.shift===layer.shift;
          const layerRows=active ? rows : rowsBySegment.get(layer.firstStart) ?? [];
          return <div key={layer.key} hidden={!active} aria-hidden={!active} style={active ? undefined : {display:"none"}}>
            {renderBoard({rows:layerRows,shift:layer.shift,cycle:layer.cycle,store:moodStore,selected,onSelect:setSelected},visibilityFor(layer.key))}
          </div>;
        })}
      </div>
    ) : null}
    {/* Recalculation messages stay below the editor so its controls do not move under the pointer. */}
    {storageWarning && <p role="status" className="text-sm text-amber-700">{t("storageWarning")}</p>}
    {pending && <div role="status"><p className="text-sm text-muted-foreground">{t("calculating")}</p>{mode==="simulation" && !canInspectExisting && <Skeleton className="mt-3 h-40 w-full"/>}</div>}
    {error && (
      <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 p-3 text-sm text-destructive" data-mood-simulation-error>
        <span>{blockedReason==="auth" ? t("signInRequired") : blockedReason==="offline" ? t("offlineBlocked") : t("error",{message:error})}</span>
        {authRequired && onRequireWebsiteAccount ? (
          <Button type="button" size="sm" variant="outline" onClick={onRequireWebsiteAccount} data-mood-auth-signin>
            {t("signInAction")}
          </Button>
        ) : null}
      </div>
    )}
    <MoodFrameWriter playback={playback} result={result} store={moodStore} selected={selected}/>
    <MoodDetailRequester playback={playback} result={result} selected={selected} detailStore={detailStore}/>
    <MoodPlaybackToolbar playback={playback} total={result?.total ?? fallbackTotal} valid={canInspectExisting} playDisabled={Boolean(authPending || authRequired || (mode!=="edit" && !canInspectExisting))} settings={effectiveSettings} minCycles={minimumCycles} setSettings={setSettings} playing={playing} togglePlay={togglePlay} setTime={setTime} speed={speed} setSpeed={setSpeed} clock={clock}/>
    <MoodTimelineSlider playback={playback} total={result?.total ?? fallbackTotal} valid={canInspectExisting} setTime={setTime} togglePlay={togglePlay}/>
    {mode==="simulation" && canInspectExisting && result && segment && <div className="space-y-5">
      {result.effectiveDormLocks.length > 0 ? (
        <p className="text-xs text-muted-foreground" data-mood-effective-dorm-locks>
          {t("effectiveDormLocks", { locks: result.effectiveDormLocks.map(formatEffectiveDormLock).join("、") })}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm text-muted-foreground">
        <span>{t("position",{cycle:segment.cycle+1,shift:segment.shift+1})}</span>
        <span>{cycles.length<2?t("needCycles"):stable?t("stable"):t("notStable")}</span>
        <span>{bottleneck?t("bottleneck",{time:clock(bottleneck.time),names:bottleneck.operators.map(name).join("、")}):t("noRed")}</span>
      </div>
      <div className="grid min-w-0 gap-5 xl:grid-cols-[240px_minmax(0,1fr)]">
        <div className="min-w-0 space-y-2">
          <MoodOperatorList store={moodStore} names={names} selected={selected} onSelect={setSelected} name={name}/>
        </div>
        <div className="min-w-0 space-y-3" data-mood-detail>
          <div className="flex flex-wrap items-baseline justify-between gap-2"><h3 className="font-medium">{name(selected)} <span className="font-number text-2xl"><MoodSelectedValue store={moodStore} name={selected}/></span><span className="text-sm text-muted-foreground"> / 24</span></h3><span className="text-sm text-muted-foreground">{currentRoom?roomName(currentRoom):t("unassigned")}</span></div>
          <div className="relative" ref={chartRef}>
            <MoodChart chart={chart} total={result.total} clock={clock} red={stats?.red} segments={result.segments} events={graphEvents} moodLabel={t("mood")}/>
            <MoodCursorOverlay playback={playback} width={chartWidth} total={result.total}/>
          </div>
          {stats && <p className="text-sm text-muted-foreground">{t("summary",{start:24,end:round(stats.end),min:round(stats.min),minTime:clock(stats.minTime),max:round(stats.max),maxTime:clock(stats.maxTime),red:round(stats.red.reduce((s,[a,b]) => s+b-a,0))})}</p>}
          <MoodShiftStats stats={shiftStats}/>
          <MoodDetailPanel store={detailStore} selected={selected} name={name}/>
          <MoodEventsList events={selectedEvents} name={name} roomName={roomName} clock={clock}/>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">{t("assumptions")}{missingTrainingWarnings.length>0 && t("missingTraining",{names:missingTrainingWarnings.map(name).join("、")})}</p>
      {otherWarnings.length > 0 ? (
        <ul role="status" className="space-y-1 text-xs text-amber-700 dark:text-amber-400" data-mood-simulation-warnings>
          {otherWarnings.map((warning, idx) => <li key={idx}>{warning}</li>)}
        </ul>
      ) : null}
    </div>}
    </div>
    {settingsOpen && <Dialog open={settingsOpen} onOpenChange={onSettingsOpenChange}><DialogContent className="max-h-[90svh] w-[calc(100vw-2rem)] max-w-[calc(100vw-2rem)] grid-rows-[auto_minmax(0,1fr)] sm:max-w-[min(960px,calc(100vw-3rem))]"><DialogHeader><DialogTitle>{t("settings")}</DialogTitle><DialogDescription>{t("settingsDescription")}</DialogDescription></DialogHeader><ScrollArea><DialogBody className="space-y-6">
      <fieldset className="space-y-3"><legend className="font-medium">{t("fiammetta")}</legend>
        <div className="flex min-h-11 items-center justify-between gap-4"><Label htmlFor={`${controlId}-fiammetta`} className="leading-5">{t("fiammettaEnabled")}</Label><Switch id={`${controlId}-fiammetta`} checked={fiammettaEnabled} onCheckedChange={onFiammettaEnabledChange}/></div>
        <p className="text-xs text-muted-foreground">{t("simulationOnly")}</p>
        {draft.shifts.map((s,i) => {
          const rule=resolveFiammettaRule(effectiveSettings.fiammetta[i], s.fiammettaTarget);
          const missingSpecifiedTarget=rule.mode==="specified" && !s.fiammettaTarget?.trim();
          const update=(patch: Partial<FiammettaRule>) => setSettings(current => {
            const base: FiammettaRule=current.fiammetta[i] ?? {mode:"specified"};
            const next: FiammettaRule={...base,...patch};
            if (patch.mode!==undefined && patch.mode!==base.mode && patch.enabled===undefined) delete next.enabled;
            return {...current,fiammetta:{...current.fiammetta,[i]:next}};
          });
          return <div key={i} className="space-y-3 rounded-lg border p-3">
            <div className="flex min-h-9 items-center justify-between gap-4"><Label htmlFor={`${controlId}-shift-${i}`}>{t("shift",{n:i+1})}</Label><Switch id={`${controlId}-shift-${i}`} checked={rule.enabled} disabled={missingSpecifiedTarget} onCheckedChange={enabled => update({enabled})}/></div>
            <div className="flex flex-wrap gap-3">
            <MoodSelect label={t("targetMode",{n:i+1})} value={rule.mode} onChange={value => update({mode:value as FiammettaRule["mode"]})} options={[{value:"specified",label:t("specified")},{value:"previous",label:t("previous")},{value:"auto",label:t("autoTarget")}]}/>
            {rule.mode==="specified" && <MoodSelect label={t("target",{n:i+1})} value={s.fiammettaTarget ?? ""} onChange={value => onTargetChange(i,value || null)} options={[{value:"",label:t("noNamedTarget")},...targetOptions]}/>}
            </div>
            <div className="flex min-h-9 items-center justify-between gap-4"><Label htmlFor={`${controlId}-wait-${i}`} className="leading-5">{t("wait")}</Label><Switch id={`${controlId}-wait-${i}`} checked={Boolean(rule.wait)} onCheckedChange={wait => update({wait})}/></div>
          </div>;
        })}
      </fieldset>
      <fieldset className="space-y-3"><legend className="font-medium">{t("idle")}</legend>
        <div className="flex min-h-11 items-center justify-between gap-4"><Label htmlFor={`${controlId}-idle`} className="leading-5">{t("idleEnabled")}</Label><Switch id={`${controlId}-idle`} checked={effectiveSettings.idleEnabled} onCheckedChange={idleEnabled => setSettings(s => ({...s,idleEnabled}))}/></div>
        <p className="text-xs text-muted-foreground">{t("idleRules")}</p>
        {pending && <p role="status" className="text-sm text-muted-foreground">{t("calculating")}</p>}
        <Accordion multiple value={idleExpanded} onValueChange={values => setIdleExpanded(values.map(String))}>
        {!pending && effectiveSettings.idleEnabled && shiftLayers.map(layer => {
          const candidates=result?.idleCandidates.filter(c => c.cycle===layer.cycle && c.shift===layer.shift) ?? [];
          if (!candidates.length) return null;
          return <AccordionItem key={layer.key} value={layer.key}><AccordionTrigger>{t("position",{cycle:layer.cycle+1,shift:layer.shift+1})} · {candidates.length}</AccordionTrigger><AccordionPanel className="space-y-3 p-3">
            <div className="flex gap-2"><Button variant="outline" size="sm" onClick={() => setSettings(current => ({...current,idle:{...current.idle,...Object.fromEntries(candidates.map(c => [`${c.cycle}:${c.shift}:${c.operator}`,{...current.idle[`${c.cycle}:${c.shift}:${c.operator}`],enabled:true}]))}}))}>{t("all")}</Button><Button variant="outline" size="sm" onClick={() => setSettings(current => ({...current,idle:{...current.idle,...Object.fromEntries(candidates.map(c => [`${c.cycle}:${c.shift}:${c.operator}`,{...current.idle[`${c.cycle}:${c.shift}:${c.operator}`],enabled:false}]))}}))}>{t("none")}</Button></div>
            {candidates.map(c => {
              const key=`${c.cycle}:${c.shift}:${c.operator}`,rule=effectiveSettings.idle[key] ?? {enabled:true};
              return <div key={key} className="space-y-2 border-t pt-3"><div className="flex min-h-9 items-center justify-between gap-4"><Label htmlFor={`${controlId}-idle-${key}`}>{name(c.operator)} <span className="font-number text-muted-foreground">{round(c.mood)}</span></Label><Switch id={`${controlId}-idle-${key}`} checked={rule.enabled} onCheckedChange={enabled => updateIdle(key,{...rule,enabled})}/></div>
                <MoodSelect label={t("idleTarget",{name:name(c.operator)})} value={rule.dorm?`dorm:${rule.dorm}`:rule.target?`op:${rule.target}`:""}
                  onChange={value => updateIdle(key,{enabled:rule.enabled,...(value.startsWith("dorm:")?{dorm:value.slice(5)}:value.startsWith("op:")?{target:value.slice(3)}:{})})}
                  options={[{value:"",label:t("automatic")},...c.options.flatMap(r => [...(r.free?[{value:`dorm:${r.room}`,label:`${roomName(r.room)} · ${t("vacancy")}`}]:[]),...r.operators.map(o => ({value:`op:${o.name}`,label:`${name(o.name)} · ${round(o.mood)}`}))])]}/>
              </div>;
            })}
          </AccordionPanel></AccordionItem>;
        })}
        </Accordion>
        {!pending && !result?.idleCandidates.length && <p className="text-sm text-muted-foreground">{t("noIdle")}</p>}
      </fieldset>
    </DialogBody></ScrollArea></DialogContent></Dialog>}
  </section>;
}
