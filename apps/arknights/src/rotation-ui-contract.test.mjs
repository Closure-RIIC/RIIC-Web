import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { URL, fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "use-intl";
import { loadMessages } from "./i18n/messages.ts";

function buildUiPlugin(root) {
  return {
    name: "ui-contract-stubs",
    setup(builder) {
      builder.onResolve({ filter: /^react$/, namespace: "stub" }, (args) => ({ path: args.path, external: true }));
      builder.onResolve({ filter: /^@\/(.*)$/ }, (args) => {
        const sub = args.path.slice(2);
        if (
          sub === "motion"
          || sub === "lib/utils"
          || sub === "rotation-presentation"
          || sub === "production-summary-adapters"
          || sub === "originium-lmd-cost"
          || sub === "daily-production"
          || sub === "daily-production-presentation"
          || sub === "product-assets"
          || sub === "mood-view-store"
          || sub === "manual-schedule"
          || sub === "manual-schedule-config"
          || sub.startsWith("i18n/")
        ) {
          return { path: path.join(root, "src", sub.endsWith(".ts") || sub.endsWith(".tsx") ? sub : `${sub}.ts`) };
        }
        return { path: args.path, namespace: "stub" };
      });
      builder.onResolve({ filter: /^\.\/AnimatedText$/ }, (args) => ({ path: args.path, namespace: "stub" }));
      builder.onResolve({ filter: /^(motion\/react|lucide-react)$/ }, (args) => ({ path: args.path, namespace: "stub" }));
      builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
        contents: `
          import { createElement } from "react";
          const pass = ({ children, ...rest }) => createElement("div", { "data-stub": rest["data-rotation-auto-mode"] ?? undefined }, children ?? null);
          export const motion = new Proxy({}, { get: () => ({ children, ...rest }) => createElement("div", rest, children ?? null) });
          export const useReducedMotion = () => true;
          export const ChevronRight = () => null;
          export const AnimatedNumber = ({ value }) => createElement("span", null, String(value));
          export const AnimatedText = ({ value }) => createElement("span", null, String(value));
          export const ShiftComparisonDetails = () => null;
          export const SummaryMetric = ({ label, value, unit }) => createElement("div", null, label, " ", value, unit ? " " + unit : "");
          export const Button = ({ children, ...props }) => createElement("button", props, children ?? null);
          export const Drawer = ({ children }) => createElement("div", null, children ?? null);
          export const Input = (props) => createElement("input", props);
          export const Label = ({ children, ...props }) => createElement("label", props, children ?? null);
          export const Tabs = ({ children, ...props }) => createElement("div", { "data-tabs-value": props.value }, children ?? null);
          export const TabsList = ({ children, ...props }) => createElement("div", props, children ?? null);
          export const TabsTrigger = ({ children, ...props }) => createElement("button", { "data-tab-trigger": props.value, ...props }, children ?? null);
          export const TabsContent = ({ children }) => createElement("div", null, children ?? null);
          export const Combobox = ({ children, value, inputValue, items = [] }) => createElement("div", {
            "data-combobox-value": value?.value ?? "",
            "data-combobox-label": inputValue ?? "",
            "data-combobox-items": JSON.stringify(items.map((item) => item.label)),
          }, children ?? null);
          export const ComboboxContent = ({ children }) => createElement("div", null, typeof children === "function" ? null : (children ?? null));
          export const ComboboxEmpty = ({ children }) => createElement("div", null, children ?? null);
          export const ComboboxInput = (props) => createElement("input", props);
          export const ComboboxItem = ({ children }) => createElement("div", null, children ?? null);
          export const ComboboxList = ({ children }) => createElement("div", null, typeof children === "function" ? null : (children ?? null));
          export const countShiftPlacementAdjustments = () => 0;
        `,
      }));
    },
  };
}

test("RotationSettings, PlanTelemetry, and PlanResultSummary enforce auto vs main_backup_24_24 isolation and hide protocol warnings", async () => {
  const messages = await loadMessages("zh-CN", [
    "components",
    "components_RotationSettings",
    "components_PlanResultSummary",
    "RotationLabels",
    "RotationPresentation",
  ]);
  const root = fileURLToPath(new URL("../", import.meta.url));
  const tempDir = await mkdtemp(path.join(root, ".ui-contract-test-"));
  try {
    const entry = path.join(tempDir, "bundle.mjs");
    await build({
      stdin: {
        contents: `
          export { RotationSettings, DEFAULT_CUSTOM_ROTATION } from ${JSON.stringify(path.join(root, "src/components/RotationSettings.tsx"))};
          export { PlanTelemetry } from ${JSON.stringify(path.join(root, "src/components/PlanTelemetry.tsx"))};
          export { PlanResultSummary } from ${JSON.stringify(path.join(root, "src/components/PlanResultSummary.tsx"))};
        `,
        resolveDir: root,
        loader: "ts",
      },
      outfile: entry,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      jsx: "automatic",
      plugins: [buildUiPlugin(root)],
    });

    const { RotationSettings, PlanTelemetry, PlanResultSummary, DEFAULT_CUSTOM_ROTATION } = await import(pathToFileURL(entry).href);
    const render = (element) => renderToStaticMarkup(
      React.createElement(IntlProvider, { locale: "zh-CN", messages, timeZone: "Asia/Shanghai" }, element),
    );

    // 1. RotationSettings exposes only the 5 public options in order, hides explicit auto hours, and preserves legacy display
    const expectedMenuLabels = [
      "一天两换三班倒 · 12/12/12",
      "一天三换三班倒 · 12/6/6",
      "主备两班轮换 · 24/24",
      "一键自动轮换",
      "自定义时长",
    ];
    const extractMenuItems = (html) => {
      const match = /data-combobox-items="([^"]*)"/.exec(html);
      assert.ok(match, "Combobox should serialize selectable option labels");
      return JSON.parse(match[1].replaceAll("&quot;", '"'));
    };

    const bareAutoHtml = render(React.createElement(RotationSettings, {
      value: "auto",
      onChange: () => {},
      custom: DEFAULT_CUSTOM_ROTATION,
      onCustomChange: () => {},
    }));
    assert.deepEqual(extractMenuItems(bareAutoHtml), expectedMenuLabels);
    assert.match(bareAutoHtml, /data-rotation-auto="true"/);
    assert.match(bareAutoHtml, /data-combobox-value="auto"/);
    assert.match(bareAutoHtml, /data-combobox-label="一键自动轮换"/);
    assert.match(bareAutoHtml, /每个设施分别配置主力和替补，使用游戏内置队列换班。/);
    assert.doesNotMatch(bareAutoHtml, /data-rotation-auto-trigger/);
    assert.doesNotMatch(bareAutoHtml, /指定班次时长/);
    assert.doesNotMatch(bareAutoHtml, /主备轮换/);

    const legacyExplicitAutoHtml = render(React.createElement(RotationSettings, {
      value: "auto_16_8",
      onChange: () => {},
      custom: DEFAULT_CUSTOM_ROTATION,
      onCustomChange: () => {},
    }));
    assert.deepEqual(extractMenuItems(legacyExplicitAutoHtml), expectedMenuLabels);
    assert.match(legacyExplicitAutoHtml, /data-rotation-auto="true"/);
    assert.match(legacyExplicitAutoHtml, /data-combobox-value="auto"/);
    assert.match(legacyExplicitAutoHtml, /data-combobox-label="一键自动轮换"/);
    assert.doesNotMatch(legacyExplicitAutoHtml, /data-rotation-auto-trigger/);
    assert.doesNotMatch(legacyExplicitAutoHtml, /指定班次时长/);

    const fixedMainBackupHtml = render(React.createElement(RotationSettings, {
      value: "main_backup_24_24",
      onChange: () => {},
      custom: DEFAULT_CUSTOM_ROTATION,
      onCustomChange: () => {},
    }));
    assert.deepEqual(extractMenuItems(fixedMainBackupHtml), expectedMenuLabels);
    assert.doesNotMatch(fixedMainBackupHtml, /data-rotation-auto/);
    assert.match(fixedMainBackupHtml, /data-combobox-value="main_backup_24_24"/);
    assert.match(fixedMainBackupHtml, /data-combobox-label="主备两班轮换 · 24\/24"/);

    for (const [legacyProfile, expectedLabel] of [
      ["main_backup_12_12", "主备轮换 · 12/12"],
      ["single_24", "单班不换 · 24"],
      ["fiammetta_8_8_4_4", "菲亚梅塔轮换 · 8/8/4/4"],
      ["abyssal_7_5_7_5", "深海猎人轮换 · 7/5/7/5"],
    ]) {
      const legacyHtml = render(React.createElement(RotationSettings, {
        value: legacyProfile,
        onChange: () => {},
        custom: DEFAULT_CUSTOM_ROTATION,
        onCustomChange: () => {},
      }));
      assert.deepEqual(extractMenuItems(legacyHtml), expectedMenuLabels);
      assert.match(legacyHtml, new RegExp(`data-combobox-value="${legacyProfile}"`));
      assert.match(legacyHtml, new RegExp(`data-combobox-label="${expectedLabel.replaceAll("/", "\\/")}"`));
    }

    // 2. PlanTelemetry keeps auto_rotation isolated from main_backup_24_24 even if profile came back normalized
    const layout = { template: "243", drone_cap: 235, scenario: {}, rooms: [{ id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } }] };
    const schedule = {
      profile_key: "main_backup_24_24",
      rotation_mode: "auto_rotation",
      execution_complete: false,
      daily_is_estimate: false,
      auto_metadata: {
        mode: "auto_rotation",
        complete: false,
        constant_dorm_support: [],
        fiammetta: { available: false, enabled: false, priority: [], targets: [], exchanges: [], recovery_per_hour: 0, service_period_hours: 0 },
        timing: { shift_hours: [16, 8] },
      },
      warnings: [
        { code: "AUTO_UNCLOSED", message: "未满足两班完全闭环，已输出最优单轮排班。" },
        { code: "TRAINING_IGNORED", message: "训练室干员已忽略自动化补位。" },
      ],
      shifts: [
        {
          index: 0,
          duration_hours: 16,
          efficiencies: { trade_efficiency: 1.5, manufacture_efficiency: 2, power_efficiency: 1.1, weighted_trade: 1, weighted_manufacture: 1.3, weighted_power: 0.7 },
          events: {},
          rooms: [{
            room_id: "trade_1",
            facility: "trade_post",
            level: 3,
            slots: [],
            product: { trade: { order: "gold" } },
            efficiency: { base_efficiency: 1, skill_efficiency: 0.5, global_efficiency: 0, total_efficiency: 1.5, order_multiplier: 1, final_efficiency: 1.5, gold_equivalent_efficiency: 1.5 },
          }],
        },
        {
          index: 1,
          duration_hours: 8,
          efficiencies: { trade_efficiency: 1.4, manufacture_efficiency: 1.9, power_efficiency: 1.1, weighted_trade: 0.46, weighted_manufacture: 0.63, weighted_power: 0.36 },
          events: {},
          rooms: [{
            room_id: "trade_1",
            facility: "trade_post",
            level: 3,
            slots: [],
            product: { trade: { order: "gold" } },
            efficiency: { base_efficiency: 1, skill_efficiency: 0.4, global_efficiency: 0, total_efficiency: 1.4, order_multiplier: 1, final_efficiency: 1.4, gold_equivalent_efficiency: 1.4 },
          }],
        },
      ],
      daily: { trade: 1.46, manufacture: 1.96, power: 1.1, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
      drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
    };
    const telemetryHtml = render(React.createElement(PlanTelemetry, { layout, schedule, activeShift: 0 }));
    assert.match(telemetryHtml, /data-rotation-mode="auto_rotation"/);
    assert.match(telemetryHtml, /一键自动轮换/);
    assert.doesNotMatch(telemetryHtml, /主备两班轮换/);
    assert.doesNotMatch(telemetryHtml, /主备轮换/);

    // 3. PlanResultSummary displays auto_rotation completeness while hiding schedule.warnings (PR #807)
    const summaryHtml = render(React.createElement(PlanResultSummary, {
      layout,
      schedule,
      activeShift: 0,
      comparison: null,
      durationMs: 120,
    }));
    assert.match(summaryHtml, /data-auto-rotation-status="true"/);
    assert.match(summaryHtml, /data-auto-rotation-complete="false"/);
    assert.match(summaryHtml, /data-maa-execution-complete="false"/);
    assert.match(summaryHtml, /16h \/ 8h/);
    assert.match(summaryHtml, /循环未闭合/);
    assert.match(summaryHtml, /MAA 排班不完整/);
    assert.doesNotMatch(summaryHtml, /data-rotation-warnings/);
    assert.doesNotMatch(summaryHtml, /未满足两班完全闭环，已输出最优单轮排班。/);
    assert.doesNotMatch(summaryHtml, /训练室干员已忽略自动化补位。/);
    assert.equal(schedule.warnings.length, 2);

    // 4. PlanResultSummary also hides protocol warnings for timed schedules (autofill / invariant diagnostics)
    const timedSchedule = {
      ...schedule,
      profile_key: "main_backup_24_24",
      rotation_mode: "timed",
      execution_complete: true,
      auto_metadata: undefined,
      warnings: [
        { code: "DORM_AUTOFILL", message: "shift 1 宿舍普通休息候选 30 人超过可用空床 18，普通休息启用 MAA autofill: 合成测试干员" },
        { code: "ROTATION_FINAL_INVARIANT", message: "rotation_final_invariant: rotation_cycle_mood failed: 合成测试干员" },
      ],
    };
    const timedSummaryHtml = render(React.createElement(PlanResultSummary, {
      layout,
      schedule: timedSchedule,
      activeShift: 0,
      comparison: null,
      durationMs: 120,
    }));
    assert.doesNotMatch(timedSummaryHtml, /data-auto-rotation-status/);
    assert.doesNotMatch(timedSummaryHtml, /data-rotation-warnings/);
    assert.doesNotMatch(timedSummaryHtml, /MAA autofill/);
    assert.doesNotMatch(timedSummaryHtml, /rotation_final_invariant/);
    assert.equal(timedSchedule.warnings.length, 2);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
