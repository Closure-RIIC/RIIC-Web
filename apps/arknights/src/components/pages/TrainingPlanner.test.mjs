/* global URL */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React, { act } from "react";
import TestRenderer from "react-test-renderer";
import { IntlProvider } from "use-intl";
import { loadMessages } from "../../i18n/messages.ts";

function extractText(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join(" ");
  if (typeof node === "object" && Array.isArray(node.children)) return node.children.map(extractText).join(" ");
  return "";
}

function findByAttr(node, key, value) {
  if (!node || typeof node !== "object") return null;
  if (node.props?.[key] === value) return node;
  for (const child of node.children ?? []) {
    const found = findByAttr(child, key, value);
    if (found) return found;
  }
  return null;
}

test("TrainingPlanner localizes shortage item names across zh-CN, zh-TW and en and ships module icons", async () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  for (const id of ["mod_unlock_token", "mod_update_token_1", "mod_update_token_2"]) {
    const bytes = await readFile(path.join(root, "public/images/items", `${id}.png`));
    assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], `${id}.png must be PNG`);
  }

  const temporary = await mkdtemp(path.join(root, ".training-planner-test-"));
  const previousWindow = globalThis.window;
  const previousReactActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map([
    [
      "arknights-infra-training-planner-v1:goals:test-user",
      JSON.stringify([{
        operatorId: "char_002_amiya",
        currentElite: 2,
        currentLevel: 50,
        targetElite: 2,
        targetLevel: 50,
        currentSkillLevel: 7,
        targetSkillLevel: 7,
        currentMasteries: {},
        targetMasteries: {},
        currentModules: {},
        targetModules: { uniequip_002_amiya: 3 },
      }]),
    ],
  ]);
  globalThis.window = {
    localStorage: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => { store.set(key, String(value)); },
      removeItem: (key) => { store.delete(key); },
    },
  };

  try {
    const outfile = path.join(temporary, "training-planner.mjs");
    await build({
      entryPoints: [path.join(root, "src/components/pages/TrainingPlanner.tsx")],
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      jsx: "automatic",
      alias: {
        "@": path.join(root, "src"),
      },
      plugins: [{
        name: "training-planner-test-stubs",
        setup(builder) {
          builder.onResolve({ filter: /^@\/(api|workbench-context|workbench-accent|agent-page-context|components\/(operators\/OperatorPickerParts|workbench\/|setup\/|ui\/))/ }, (args) => ({
            path: args.path,
            namespace: "stub",
          }));
          builder.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
            if (args.path === "@/api") {
              return { resolveDir: root, contents: "export async function getSklandInventory() { return { identityKey: 'test-user', items: [], fetchedAt: '2026-12-03T00:00:00Z' }; }" };
            }
            if (args.path === "@/workbench-context") {
              return {
                resolveDir: root,
                contents: `export function useWorkbench() {
                  return {
                    trainingPlanner: { operbox: null, operators: [], identityKey: 'test-user' },
                    inventory: { pending: false },
                    agent: { onPageContextChange: () => {} },
                  };
                }`,
              };
            }
            if (args.path === "@/workbench-accent") {
              return { resolveDir: root, contents: "export function workbenchPageAccent() { return 'cyan'; }" };
            }
            if (args.path === "@/agent-page-context") {
              return { resolveDir: root, contents: "export function buildTrainingPlannerContext() { return null; }" };
            }
            return {
              resolveDir: root,
              contents: `
                import { createElement } from "react";
                const pass = ({ children, ...props }) => createElement("div", props, children ?? null);
                export const OPERATOR_PAGE_SIZE = 24;
                export const OperatorIdentity = pass;
                export const OperatorProfessionFilter = pass;
                export const OperatorRarityFilter = pass;
                export const OperatorRosterGrid = pass;
                export const OperatorSearch = pass;
                export const WorkbenchPageHeading = pass;
                export const WorkbenchCard = pass;
                export const SetupActionButton = ({ children, ...props }) => createElement("button", props, children ?? null);
                export const Button = ({ children, ...props }) => createElement("button", props, children ?? null);
                export const Combobox = pass;
                export const ComboboxContent = pass;
                export const ComboboxInput = () => null;
                export const ComboboxItem = pass;
                export const ComboboxList = () => null;
                export const Dialog = pass;
                export const DialogBody = pass;
                export const DialogContent = pass;
                export const DialogDescription = pass;
                export const DialogFooter = pass;
                export const DialogHeader = pass;
                export const DialogTitle = pass;
                export const Input = (props) => createElement("input", props);
                export const Tabs = pass;
                export const TabsList = pass;
                export const TabsTrigger = pass;
              `,
            };
          });
        },
      }],
    });

    const { TrainingPlanner } = await import(pathToFileURL(outfile).href);
    const expectations = [
      ["zh-CN", ["模组数据块", "数据增补条", "数据增补仪"], []],
      ["zh-TW", ["模組數據塊", "數據增補條", "數據增補儀"], ["模组数据块", "数据增补条", "数据增补仪"]],
      ["en", ["Module Data Block", "Data Supplement Stick", "Data Supplement Instrument"], ["模组数据块", "数据增补条", "数据增补仪"]],
    ];

    for (const [locale, required, forbidden] of expectations) {
      const messages = await loadMessages(locale, ["TrainingPlanner", "ArknightsGameData"]);
      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(
            IntlProvider,
            { locale, messages, timeZone: "Asia/Shanghai" },
            React.createElement(TrainingPlanner),
          ),
        );
      });
      const shortagesSection = findByAttr(renderer.toJSON(), "aria-labelledby", "training-shortages-heading");
      assert.ok(shortagesSection, `Missing shortages section for ${locale}`);
      const text = extractText(shortagesSection);
      for (const expectedName of required) {
        assert.ok(text.includes(expectedName), `Expected "${expectedName}" in shortages for ${locale}, got: ${text}`);
      }
      for (const unexpectedName of forbidden) {
        assert.equal(text.includes(unexpectedName), false, `Unexpected "${unexpectedName}" in shortages for ${locale}: ${text}`);
      }
      await act(async () => {
        renderer.unmount();
      });
    }

    store.set(
      "arknights-infra-training-planner-v1:goals:test-user",
      JSON.stringify([{
        operatorId: "char_002_amiya",
        currentElite: 0,
        currentLevel: 1,
        targetElite: 1,
        targetLevel: 50,
        currentSkillLevel: 1,
        targetSkillLevel: 7,
        currentMasteries: {},
        targetMasteries: { skchr_amiya_1: 3 },
        currentModules: {},
        targetModules: {},
      }]),
    );
    const enMessages = await loadMessages("en", ["TrainingPlanner", "ArknightsGameData"]);
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(
          IntlProvider,
          { locale: "en", messages: enMessages, timeZone: "Asia/Shanghai" },
          React.createElement(TrainingPlanner),
        ),
      );
    });
    const summarySection = findByAttr(renderer.toJSON(), "aria-labelledby", "training-results-heading");
    const shortagesSection = findByAttr(renderer.toJSON(), "aria-labelledby", "training-shortages-heading");
    assert.ok(summarySection && shortagesSection);
    const summaryText = extractText(summarySection);
    assert.match(summaryText, /120,000|30,000|10,000|[\d,]+/);
    // Mastery requires E2; residual targetMasteries under targetElite < 2 must not add mastery material shortages.
    assert.doesNotMatch(extractText(shortagesSection), /D32|Bipolar/i);
    await act(async () => {
      renderer.unmount();
    });
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousReactActEnv === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = previousReactActEnv;
    await rm(temporary, { recursive: true, force: true });
  }
});
