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
          export const Combobox = ({ children, value, inputValue }) => createElement("div", { "data-combobox-value": value?.value ?? "", "data-combobox-label": inputValue ?? "" }, children ?? null);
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

test("RotationSettings, PlanTelemetry, and PlanResultSummary enforce auto vs main_backup_24_24 isolation and surface warnings", async () => {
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

    // 1. Bare "auto" vs explicit "auto_16_8" vs "main_backup_24_24" in RotationSettings
    const bareAutoHtml = render(React.createElement(RotationSettings, {
      value: "auto",
      onChange: () => {},
      custom: DEFAULT_CUSTOM_ROTATION,
      onCustomChange: () => {},
    }));
    assert.match(bareAutoHtml, /data-rotation-auto="true"/);
    assert.match(bareAutoHtml, /data-rotation-auto-mode="default"/);
    assert.match(bareAutoHtml, /data-combobox-value="auto"/);
    assert.match(bareAutoHtml, /自动轮换/);
    assert.doesNotMatch(bareAutoHtml, /主备轮换/);

    const explicitAutoHtml = render(React.createElement(RotationSettings, {
      value: "auto_16_8",
      onChange: () => {},
      custom: DEFAULT_CUSTOM_ROTATION,
      onCustomChange: () => {},
    }));
    assert.match(explicitAutoHtml, /data-rotation-auto-mode="explicit"/);
    assert.match(explicitAutoHtml, /value="16"/);
    assert.match(explicitAutoHtml, /value="8"/);
    assert.doesNotMatch(explicitAutoHtml, /min="0\.5"/);
    assert.match(explicitAutoHtml, /总计 24 小时/);
    assert.doesNotMatch(explicitAutoHtml, /主备轮换/);

    const subHalfHourAutoHtml = render(React.createElement(RotationSettings, {
      value: "auto_0.25_23.75",
      onChange: () => {},
      custom: DEFAULT_CUSTOM_ROTATION,
      onCustomChange: () => {},
    }));
    assert.doesNotMatch(subHalfHourAutoHtml, /data-invalid="true"/);
    assert.match(subHalfHourAutoHtml, /总计 24 小时/);

    const fixedMainBackupHtml = render(React.createElement(RotationSettings, {
      value: "main_backup_24_24",
      onChange: () => {},
      custom: DEFAULT_CUSTOM_ROTATION,
      onCustomChange: () => {},
    }));
    assert.doesNotMatch(fixedMainBackupHtml, /data-rotation-auto/);
    assert.match(fixedMainBackupHtml, /data-combobox-value="main_backup_24_24"/);
    assert.match(fixedMainBackupHtml, /主备轮换/);

    // 2. PlanTelemetry keeps auto_rotation isolated from main_backup_24_24 even if profile came back normalized
    const layout = { template: "243", drone_cap: 235, scenario: {}, rooms: [{ id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } }] };
    const rotation = {
      profile: "main_backup_24_24",
      rotation_mode: "auto_rotation",
      auto_rotation: {
        mode: "auto_rotation",
        complete: false,
        maa_execution_complete: false,
        rooms: [],
        timing: { shift_hours: [16, 8] },
      },
      warnings: ["未满足两班完全闭环，已输出最优单轮排班。", "训练室干员已忽略自动化补位。"],
      shifts: [
        { index: 0, duration_hours: 16, active_teams: [], resting_team: "", scores: { trade_score: 1.5, manu_prod_sum: 2, power_charge_sum: 1.1, room_lines: [{ room_id: "trade_1", total_efficiency: 1.5, final_efficiency: 1.5, order_multiplier: 1 }] } },
        { index: 1, duration_hours: 8, active_teams: [], resting_team: "", scores: { trade_score: 1.4, manu_prod_sum: 1.9, power_charge_sum: 1.1, room_lines: [{ room_id: "trade_1", total_efficiency: 1.4, final_efficiency: 1.4, order_multiplier: 1 }] } },
      ],
      daily: { trade: 1.46, manufacture: 1.96, power: 1.1 },
    };
    const telemetryHtml = render(React.createElement(PlanTelemetry, { layout, rotation, activeShift: 0 }));
    assert.match(telemetryHtml, /data-rotation-mode="auto_rotation"/);
    assert.match(telemetryHtml, /自动轮换/);
    assert.doesNotMatch(telemetryHtml, /主备轮换/);

    // 3. PlanResultSummary renders rotation.warnings verbatim and displays auto_rotation completeness
    const summaryHtml = render(React.createElement(PlanResultSummary, {
      layout,
      rotation,
      maa: {
        title: "test",
        description: "",
        plans: [
          { name: "1", description: "", rooms: { trading: [{ operators: [], product: "LMD" }] } },
          { name: "2", description: "", rooms: { trading: [{ operators: [], product: "LMD" }] } },
        ],
      },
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
    assert.match(summaryHtml, /data-rotation-warnings="true"/);
    assert.match(summaryHtml, /未满足两班完全闭环，已输出最优单轮排班。/);
    assert.match(summaryHtml, /训练室干员已忽略自动化补位。/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
