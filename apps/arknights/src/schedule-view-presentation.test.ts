import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { URL, fileURLToPath, pathToFileURL } from "node:url";
import { compileFunction } from "node:vm";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create } from "react-test-renderer";
import { IntlProvider } from "use-intl";

import { loadMessages } from "./i18n/messages.ts";
import * as presentation from "./schedule-view-presentation.ts";
import { shiftToRows } from "./schedule.ts";
import type { BaseBlueprint } from "@riic/arknights-domain/types";
import {
  COMPACT_CARD_CLASS,
  COMPACT_HEADER_CLASS,
  COMPACT_OPERATOR_ROW_CLASS,
  COMPACT_OPERATOR_SIZE_CLASS,
  COMPACT_ROOM_TITLE_CLASS,
  LEVEL_DIAMOND_METRICS,
  OPERATOR_NAME_SIZE_CLASS,
  ROOM_GRID_TONES,
  compactFactoryAccent,
  compactTradeAccent,
  levelDiamondCount,
  roomGridTone,
} from "./schedule-view-presentation.ts";

test("uses the smaller operator name size in both schedule views", () => {
  assert.equal(OPERATOR_NAME_SIZE_CLASS, "text-xs max-sm:text-[10px]");
});

test("defines narrow level diamonds for list, mobile, and compact views", () => {
  assert.deepEqual(LEVEL_DIAMOND_METRICS, {
    list: { height: 20, width: 10, gap: 2 },
    listMobile: { height: 16, width: 8, gap: 1.5 },
    compact: { height: 14, width: 7.5, gap: 1.5 },
  });
  assert.equal(levelDiamondCount(undefined), 0);
  assert.equal(levelDiamondCount(1), 1);
  assert.equal(levelDiamondCount(3), 3);
  assert.equal(levelDiamondCount(7), 5);
});

test("uses an orange control grid and a pale blue grid everywhere else", () => {
  assert.deepEqual(roomGridTone("control"), ROOM_GRID_TONES.control);
  assert.deepEqual(roomGridTone("trading"), ROOM_GRID_TONES.default);
  assert.deepEqual(roomGridTone("manufacture"), ROOM_GRID_TONES.default);
  assert.deepEqual(roomGridTone("dormitory"), ROOM_GRID_TONES.default);
});

test("keeps compact operators responsive, left aligned, and eight pixels apart", () => {
  assert.equal(
    COMPACT_OPERATOR_SIZE_CLASS,
    "[--operator-slot-size:clamp(64px,5.9vw,76px)]",
  );
  assert.equal(
    COMPACT_OPERATOR_ROW_CLASS,
    "flex items-start justify-start gap-2",
  );
});

test("widens the compact two-column stack and includes processing", () => {
  assert.equal(
    presentation.COMPACT_GRID_CLASS,
    "flex items-stretch gap-3",
  );
  assert.equal(
    presentation.COMPACT_COLUMN_CLASS,
    "flex min-w-0 flex-col gap-3",
  );
  const rows = shiftToRows({
    index: 0,
    duration_hours: 12,
    efficiencies: { trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    events: {},
    rooms: [
      { room_id: "workshop", facility: "workshop", level: 3, slots: [] },
      { room_id: "power_1", facility: "power_plant", level: 3, slots: [] },
      { room_id: "dorm_1", facility: "dormitory", level: 5, slots: [] },
    ],
  });
  assert.deepEqual(rows.map((row) => row.group).sort(), ["dormitory", "power", "processing"]);
});

test("stretches compact columns and lets dormitories share remaining height", () => {
  assert.equal(
    presentation.COMPACT_DORM_WRAPPER_CLASS,
    "flex min-h-0 flex-1",
  );
  assert.equal(
    presentation.COMPACT_DORM_OPERATOR_AREA_CLASS,
    "flex min-h-0 flex-1 items-center",
  );
});

test("right-aligns operators in horizontal three-power cards", () => {
  assert.equal(
    presentation.COMPACT_POWER_CARD_CLASS,
    "infra-room-surface relative grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2 overflow-hidden px-3 py-2",
  );
  assert.equal(
    presentation.COMPACT_POWER_OPERATOR_ROW_CLASS,
    "flex items-start justify-end gap-2",
  );
});

test("reuses list room backgrounds in every compact card", () => {
  assert.equal(
    presentation.COMPACT_ROOM_BACKGROUND_CLASS,
    "infra-room-emblem pointer-events-none absolute inset-0 bg-no-repeat",
  );
  assert.deepEqual(presentation.COMPACT_ROOM_BACKGROUND_STYLE, {
    backgroundPosition: "-18px center",
    backgroundSize: "auto 100%",
  });
});

test("pins every compact room title to the shared top position", () => {
  assert.equal(
    COMPACT_CARD_CLASS,
    "infra-room-surface relative flex flex-col justify-start gap-2 overflow-hidden px-3 py-2",
  );
  assert.equal(
    COMPACT_HEADER_CLASS,
    "flex h-7 shrink-0 items-center gap-1.5",
  );
  assert.equal(
    COMPACT_ROOM_TITLE_CLASS,
    "shrink-0 whitespace-nowrap text-sm font-medium tracking-[-0.02em] text-white",
  );
});

test("renders highlighted products as text-only accents", () => {
  assert.equal(
    compactTradeAccent("gold"),
    "infra-room-value border-transparent bg-transparent text-[#22BBFF]",
  );
  assert.equal(
    compactFactoryAccent("gold"),
    "infra-room-value border-transparent bg-transparent text-[#FFD800]",
  );
  assert.equal(
    compactFactoryAccent("battle_record"),
    "infra-room-value border-transparent bg-transparent text-[#4DB9FF]",
  );
  assert.equal(
    compactTradeAccent("originium"),
    "infra-room-value border-transparent bg-transparent text-[#fb7e7e]",
  );
  assert.equal(
    compactFactoryAccent("originium"),
    "infra-room-value border-transparent bg-transparent text-[#fb7e7e]",
  );
});

test("preserves every other compact product treatment", () => {
  assert.equal(
    compactFactoryAccent("all"),
    "border-transparent bg-[#FFD800] text-[#313131]",
  );
  assert.equal(
    compactFactoryAccent("unknown"),
    "border-white/20 text-white bg-[#3C3C3C]/70",
  );
});

const REAL_SRC_SUBPATHS = new Set([
  "components",
  "components/CompactScheduleView",
  "lib/utils",
  "motion",
  "rotation-presentation",
  "schedule",
  "recycling-room",
  "schedule-view-presentation",
  "schedule-list-layout",
  "room-visuals",
  "operator-presentation",
  "product-assets",
  "mood-view-store",
  "i18n/game-data",
]);

function buildScheduleComponentsPlugin(root: string, compactModuleStub?: string) {
  return {
    name: "schedule-components-test-stubs",
    setup(builder: import("esbuild").PluginBuild) {
      builder.onResolve({ filter: /^react$/, namespace: "stub" }, (args) => ({ path: args.path, external: true }));
      builder.onResolve({ filter: /^\.\/AnimatedText$/ }, () => ({ path: "stub:animated-text", namespace: "stub" }));
      builder.onResolve({ filter: /^@\/(.*)$/ }, (args) => {
        const sub = args.path.slice(2);
        if (sub === "components/CompactScheduleView" && args.kind === "dynamic-import" && compactModuleStub) {
          return { path: compactModuleStub, external: true };
        }
        if (REAL_SRC_SUBPATHS.has(sub) || sub.startsWith("i18n/helpers/")) {
          if (sub === "components") return { path: path.join(root, "src/components.tsx") };
          if (sub === "components/CompactScheduleView") return { path: path.join(root, "src/components/CompactScheduleView.tsx") };
          return { path: path.join(root, "src", sub.endsWith(".ts") || sub.endsWith(".tsx") ? sub : `${sub}.ts`) };
        }
        if (sub === "i18n/game-data-client") return { path: "stub:game-data-client", namespace: "stub" };
        if (sub === "i18n/features-client") return { path: "stub:features-client", namespace: "stub" };
        if (sub === "components/AnimatedText") return { path: "stub:animated-text", namespace: "stub" };
        if (sub === "components/DroneIcon") return { path: "stub:drone-icon", namespace: "stub" };
        if (sub === "components/CachedScheduleView" || sub === "components/schedule-layout-transition") {
          return { path: "stub:passthrough", namespace: "stub" };
        }
        if (sub === "components/setup/SetupStepper") {
          return { path: "stub:setup-stepper", namespace: "stub" };
        }
        return { path: `stub:${sub}`, namespace: "stub" };
      });
      builder.onResolve({ filter: /^(motion\/react|lucide-react|@base-ui\/react\/select)$/ }, (args) => ({
        path: `stub:${args.path}`,
        namespace: "stub",
      }));
      builder.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
        if (args.path === "stub:setup-stepper") {
          return {
            contents: `
              import { createElement } from "react";
              export const SetupStepper = ({ value, min, max, ariaLabel }) => createElement("div", { "data-stepper": ariaLabel, "data-value": value, "data-min": min, "data-max": max });
            `,
          };
        }
        if (args.path === "stub:game-data-client") {
          return { contents: `export const useGameCatalog = () => undefined;` };
        }
        if (args.path === "stub:features-client") {
          return { contents: `export const lazyWithMessages = () => () => null;` };
        }
        if (args.path === "stub:animated-text") {
          return {
            contents: `
              import { createElement } from "react";
              export const AnimatedNumber = ({ value }) => createElement("span", null, String(value));
              export const AnimatedText = ({ value }) => createElement("span", null, String(value));
            `,
          };
        }
        if (args.path === "stub:drone-icon") {
          return { contents: `export const DroneIcon = () => null;` };
        }
        if (args.path === "stub:motion/react") {
          return {
            contents: `
              import { createElement } from "react";
              export const AnimatePresence = ({ children }) => createElement("div", null, children ?? null);
              export const motion = new Proxy({}, { get: () => ({ children, ...rest }) => createElement("div", rest, children ?? null) });
              export const useReducedMotion = () => true;
            `,
          };
        }
        if (args.path === "stub:lucide-react") {
          return {
            contents: `
              import { createElement } from "react";
              export default null;
              const icon = (name) => (props) => createElement("svg", { "data-icon": name, ...props });
              export const Check = icon("Check");
              export const ChevronDown = icon("ChevronDown");
              export const ArrowLeftRight = icon("ArrowLeftRight");
              export const FileWarning = icon("FileWarning");
              export const Loader2 = icon("Loader2");
              export const LockKeyhole = icon("LockKeyhole");
              export const LockKeyholeOpen = icon("LockKeyholeOpen");
              export const Play = icon("Play");
              export const Smile = icon("Smile");
              export const Package = icon("Package");
              export const Trash2 = icon("Trash2");
            `,
          };
        }
        if (args.path === "stub:@base-ui/react/select") {
          return {
            contents: `
              import { createElement } from "react";
              const pass = ({ children }) => createElement("div", null, children ?? null);
              export const Select = { Root: pass, Trigger: pass, Value: pass, Icon: pass, Portal: pass, Positioner: pass, Popup: pass, Item: pass, ItemText: pass };
            `,
          };
        }
        return {
          contents: `
            import { createElement } from "react";
            const pass = ({ children, ...rest }) => createElement("div", rest, children ?? null);
            export const Accordion = pass;
            export const AccordionItem = pass;
            export const AccordionPanel = pass;
            export const AccordionTrigger = pass;
            export const Button = ({ children, ...rest }) => createElement("button", rest, children ?? null);
            export const Dialog = pass;
            export const DialogContent = pass;
            export const DialogDescription = pass;
            export const DialogHeader = pass;
            export const DialogTitle = pass;
            export const Kbd = pass;
            export const KbdGroup = pass;
            export const Skeleton = pass;
            export const SkeletonSwap = ({ ready, skeleton, children }) => ready
              ? createElement("div", null, children)
              : createElement("div", { "data-compact-skeleton-commit": true, ref: () => {} }, skeleton);
            export const CachedScheduleView = ({ mode, children }) => createElement("div", { "data-cached-mode": mode }, children);
            export const transitionScheduleLayout = (_board, _mode, update) => update();
            export const SetupStepper = pass;
            export const Tabs = ({ children, ...rest }) => createElement("div", { "data-tabs-value": rest.value }, children ?? null);
            export const TabsList = ({ children, ...rest }) => createElement("div", rest, children ?? null);
            export const TabsTrigger = ({ children, ...rest }) => createElement("button", { "data-tab-trigger": rest.value, ...rest }, children ?? null);
            export const Tooltip = pass;
            export const TooltipContent = pass;
            export const TooltipTrigger = ({ render }) => render ?? null;
            export const ToggleGroup = pass;
            export const ToggleGroupItem = pass;
          `,
        };
      });
    },
  };
}

test("ShiftTabs hides duration on auto_rotation, LayoutEditor matches layout.rooms, CompactScheduleView adapts Lv.1 recycle and renders dorm locks", async () => {
  const messages = await loadMessages("zh-CN", [
    "components",
    "components_CompactScheduleView",
    "AK_components",
    "RotationPresentation",
    "RotationLabels",
    "RecyclingRoom",
    "Rooms",
    "OperatorPresentation",
    "ArknightsGameData",
  ]);
  const root = fileURLToPath(new URL("../", import.meta.url));
  const tempDir = await mkdtemp(path.join(root, ".schedule-view-test-"));
  try {
    const entry = path.join(tempDir, "bundle.mjs");
    await build({
      stdin: {
        contents: `
          export { registerMessages } from "@riic/arknights-domain/i18n/localize";
          export { ShiftTabs, LayoutEditor, OperatorSlot, roomSlotCountFor } from ${JSON.stringify(path.join(root, "src/components.tsx"))};
          export { CompactScheduleView } from ${JSON.stringify(path.join(root, "src/components/CompactScheduleView.tsx"))};
        `,
        resolveDir: root,
        loader: "ts",
      },
      outfile: entry,
      bundle: true,
      platform: "node",
      format: "esm",
      external: ["react", "react-dom", "use-intl", "clsx", "tailwind-merge", "class-variance-authority"],
      jsx: "automatic",
      plugins: [buildScheduleComponentsPlugin(root)],
    });

    const { registerMessages: registerBundleMessages, ShiftTabs, LayoutEditor, OperatorSlot, roomSlotCountFor, CompactScheduleView } = await import(pathToFileURL(entry).href);
    registerBundleMessages("zh-CN", messages);
    const render = (element: React.ReactElement) => renderToStaticMarkup(
      React.createElement(IntlProvider, { locale: "zh-CN", messages, timeZone: "Asia/Shanghai", children: element }),
    );

    // 1. ShiftTabs hides 24h evaluation window on auto_rotation profiles while keeping timed durations
    const autoTabsHtml = render(React.createElement(ShiftTabs, {
      shifts: [{ duration_hours: 24, name: "shift-1" }, { duration_hours: 24, name: "shift-2" }],
      profile: "auto",
      active: 0,
      onChange: () => {},
    }));
    assert.match(autoTabsHtml, /第 1 班/);
    assert.match(autoTabsHtml, /第 2 班/);
    assert.doesNotMatch(autoTabsHtml, /24h/);

    const timedTabsHtml = render(React.createElement(ShiftTabs, {
      shifts: [{ duration_hours: 12, name: "shift-1" }, { duration_hours: 6, name: "shift-2" }],
      profile: "abc_12_6_6",
      active: 0,
      onChange: () => {},
    }));
    assert.match(timedTabsHtml, /第 1 班 · 12h/);
    assert.match(timedTabsHtml, /第 2 班 · 6h/);

    // 2. roomSlotCountFor adapts recycle capacity by level
    assert.equal(roomSlotCountFor("recycle", 1), 1);
    assert.equal(roomSlotCountFor("recycle", 2), 2);
    assert.equal(roomSlotCountFor("recycle", 3), 2);

    // 3. LayoutEditor strictly follows layout.rooms without injecting virtual recycle
    const layoutWithoutRecycle: BaseBlueprint = {
      template: "legacy_v5",
      drone_cap: 200,
      scenario: {},
      rooms: [{ id: "control", kind: "control_center", level: 5 }],
    };
    const editorWithoutRecycleHtml = render(React.createElement(LayoutEditor, {
      layout: layoutWithoutRecycle,
      onFactoryRecipeChange: () => {},
      onTradeOrderChange: () => {},
      onRoomLevelChange: () => {},
    }));
    assert.doesNotMatch(editorWithoutRecycleHtml, /data-room-group="recycle"/);

    const layoutWithRecycle: BaseBlueprint = {
      template: "243",
      drone_cap: 200,
      scenario: {},
      rooms: [
        { id: "control", kind: "control_center", level: 5 },
        { id: "recycle", kind: "recycle", level: 1 },
      ],
    };
    const editorWithRecycleHtml = render(React.createElement(LayoutEditor, {
      layout: layoutWithRecycle,
      onFactoryRecipeChange: () => {},
      onTradeOrderChange: () => {},
      onRoomLevelChange: () => {},
    }));
    assert.match(editorWithRecycleHtml, /data-room-group="recycle"/);

    // 4. OperatorSlot & CompactScheduleView render dorm bed locks and Lv.1 recycle 1-slot capacity
    const lockedEditableSlotHtml = render(React.createElement(OperatorSlot, {
      slot: undefined,
      autofill: false,
      locked: true,
      onToggleLock: () => {},
    }));
    assert.match(lockedEditableSlotHtml, /data-dorm-slot-toggle/);
    assert.match(lockedEditableSlotHtml, /data-dorm-slot-locked/);
    assert.match(lockedEditableSlotHtml, /aria-pressed="true"/);
    assert.match(lockedEditableSlotHtml, /aria-label="解锁此床位"/);
    assert.match(lockedEditableSlotHtml, /data-icon="LockKeyhole"/);

    const lockedReadonlySlotHtml = render(React.createElement(OperatorSlot, {
      slot: { name: "阿米娅", label: "阿米娅" },
      locked: true,
    }));
    assert.doesNotMatch(lockedReadonlySlotHtml, /data-dorm-slot-toggle/);
    assert.match(lockedReadonlySlotHtml, /data-dorm-slot-locked/);
    assert.match(lockedReadonlySlotHtml, /title="床位已锁定"/);

    const compactLayout: BaseBlueprint = {
      template: "243",
      drone_cap: 200,
      scenario: {},
      rooms: [
        { id: "control", kind: "control_center", level: 5 },
        { id: "dorm_1", kind: "dormitory", level: 5 },
        { id: "recycle", kind: "recycle", level: 1 },
      ],
    };
    const compactRows = shiftToRows(undefined, compactLayout).map((row) => (
      row.group === "dormitory"
        ? {
          ...row,
          autofill: true,
          slotAssignments: [{ name: "砾", label: "砾" }, undefined, undefined, undefined, undefined],
          lockedSlotIndices: [0, 1],
        }
        : row
    ));
    const compactHtml = render(React.createElement(CompactScheduleView, {
      rows: compactRows,
      layout: compactLayout,
      activeShift: 0,
      shiftDirection: 0,
      roomProducts: new Map(),
      onSlotClick: () => {},
      onDormLockToggle: () => {},
    }));
    const recycleSectionMatch = compactHtml.match(/data-room-group="recycle"[\s\S]*$/);
    assert.ok(recycleSectionMatch);
    const recycleHead = recycleSectionMatch[0].split("data-room-group=")[1] ?? "";
    assert.equal((recycleHead.match(/data-operator-identity=/g) ?? []).length, 1);
    assert.equal((compactHtml.match(/data-dorm-slot-toggle/g) ?? []).length, 5);
    assert.equal((compactHtml.match(/data-dorm-slot-locked="true"/g) ?? []).length, 2);
    // Locked empty bed (index 1) must not display AUTO, leaving 3 unlocked empty beds with AUTO
    assert.equal((compactHtml.match(/data-operator-identity="autofill"/g) ?? []).length, 3);
    // Locked beds (2/5) disable slot replacement ("可编辑" badge), while unlocked beds (3/5) + control (5) + recycle Lv.1 (1) keep it
    assert.equal((compactHtml.match(/>可编辑</g) ?? []).length, 9);

    const compactLayoutLv2: BaseBlueprint = {
      ...compactLayout,
      rooms: [
        { id: "control", kind: "control_center", level: 5 },
        { id: "dorm_1", kind: "dormitory", level: 5 },
        { id: "recycle", kind: "recycle", level: 2 },
      ],
    };
    const compactLv2Html = render(React.createElement(CompactScheduleView, {
      rows: shiftToRows(undefined, compactLayoutLv2),
      layout: compactLayoutLv2,
      activeShift: 0,
      shiftDirection: 0,
      roomProducts: new Map(),
    }));
    const recycleLv2Match = compactLv2Html.match(/data-room-group="recycle"[\s\S]*$/);
    assert.ok(recycleLv2Match);
    const recycleLv2Head = recycleLv2Match[0].split("data-room-group=")[1] ?? "";
    assert.equal((recycleLv2Head.match(/data-operator-identity=/g) ?? []).length, 2);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("ScheduleBoard prewarms only in normal mode and mounts cached compact views on the first desktop frame", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const compactModuleStub = "test-compact-schedule-view";
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { registerMessages } from "@riic/arknights-domain/i18n/localize";
        export { ScheduleBoard } from "@/components";
        export { MoodViewStore } from "@/mood-view-store";
        export { IntlProvider } from "use-intl";
      `,
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    // Lower import() to an async require so the test counts requests, including cache hits in Node's loader.
    supported: { "dynamic-import": false },
    external: ["react", "clsx", "tailwind-merge", "class-variance-authority"],
    jsx: "automatic",
    plugins: [buildScheduleComponentsPlugin(root, compactModuleStub)],
  });
  const require = createRequire(import.meta.url);
  let compactLoadRequests = 0;
  let compactMounts = 0;
  let skeletonMounts = 0;
  function CompactScheduleViewStub() {
    React.useLayoutEffect(() => { compactMounts += 1; }, []);
    return React.createElement("div", { "data-compact-view": true });
  }
  const module = {
    exports: {} as {
      registerMessages: typeof import("@riic/arknights-domain/i18n/localize").registerMessages;
      ScheduleBoard: typeof import("./components.tsx").ScheduleBoard;
      MoodViewStore: typeof import("./mood-view-store.ts").MoodViewStore;
      IntlProvider: typeof IntlProvider;
    },
  };
  compileFunction(outputFiles[0].text, ["require", "module"])((specifier: string) => {
    if (specifier !== compactModuleStub) return require(specifier);
    compactLoadRequests += 1;
    return { CompactScheduleView: CompactScheduleViewStub };
  }, module);
  const { ScheduleBoard, MoodViewStore, registerMessages, IntlProvider: ClientIntlProvider } = module.exports;
  const messages = await loadMessages("zh-CN", ["components", "AK_components", "Rooms", "ArknightsGameData"]);
  registerMessages("zh-CN", messages);

  const layout: BaseBlueprint = {
    template: "243",
    drone_cap: 200,
    scenario: {},
    rooms: [{ id: "control", kind: "control_center", level: 5 }],
  };
  const props: React.ComponentProps<typeof ScheduleBoard> = {
    layout,
    rows: shiftToRows(undefined, layout),
    activeShift: 0,
    roomProducts: new Map(),
    viewModeControl: "select",
    onFactoryRecipeChange: () => {},
    onTradeOrderChange: () => {},
  };
  const globals = globalThis as Record<string, unknown>;
  const previousWindow = globals.window;
  const previousActEnvironment = globals.IS_REACT_ACT_ENVIRONMENT;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  globals.window = {
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    setTimeout,
    clearTimeout,
  };
  const boards = new Set<ReturnType<typeof create>>();
  function mount(boardProps: typeof props) {
    let board: ReturnType<typeof create> | undefined;
    act(() => {
      board = create(React.createElement(ClientIntlProvider, {
        locale: "zh-CN",
        messages,
        timeZone: "Asia/Shanghai",
        children: React.createElement(ScheduleBoard, boardProps),
      }), {
        createNodeMock(element) {
          const nodeProps = element.props as Record<string, unknown>;
          if (nodeProps["data-compact-skeleton-commit"]) skeletonMounts += 1;
          return {};
        },
      });
    });
    assert.ok(board);
    boards.add(board);
    return board;
  }
  function mountedModes(board: ReturnType<typeof create>) {
    return board.root.findAllByType("div")
      .map((node) => node.props["data-cached-mode"])
      .filter(Boolean);
  }
  function unmount(board: ReturnType<typeof create>) {
    act(() => board.unmount());
    boards.delete(board);
  }

  try {
    const simulationProps = { ...props, simulation: new MoodViewStore(() => {}) };
    const cold = mount(simulationProps);
    assert.equal(cold.root.findAllByProps({ "data-compact-schedule-loading": true }).length, 1);
    await act(async () => { await delay(625); });
    assert.deepEqual(mountedModes(cold), ["compact"]);
    assert.equal(cold.root.findAllByProps({ "data-compact-view": true }).length, 1);
    assert.equal(compactLoadRequests, 1);
    assert.ok(skeletonMounts > 0);
    unmount(cold);

    const previousSkeletonMounts = skeletonMounts;
    const previousCompactMounts = compactMounts;
    const warm = mount(simulationProps);
    assert.deepEqual(mountedModes(warm), ["compact"]);
    assert.equal(warm.root.findAllByProps({ "data-compact-view": true }).length, 1);
    assert.equal(compactMounts, previousCompactMounts + 1);
    assert.equal(skeletonMounts, previousSkeletonMounts);
    assert.equal(compactLoadRequests, 1);

    const selectMode = (mode: "list" | "compact") =>
      act(async () => { warm.root.findByType("select").props.onChange({ target: { value: mode } }); });
    await selectMode("list");
    assert.deepEqual(mountedModes(warm), ["list"]);
    await selectMode("compact");
    assert.deepEqual(mountedModes(warm), ["compact"]);
    assert.equal(compactLoadRequests, 1);
    unmount(warm);

    const normal = mount(props);
    assert.deepEqual(mountedModes(normal), ["compact"]);
    await act(async () => { await delay(625); });
    assert.deepEqual(mountedModes(normal), ["list", "compact"]);
  } finally {
    for (const board of boards) unmount(board);
    globals.window = previousWindow;
    globals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  }
});
