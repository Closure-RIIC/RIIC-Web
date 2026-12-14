/**
 * Test doubles for the host ports.
 *
 * MOCK COVERAGE (report separately from real coverage): Skland, MAA workspace, solver, artifact store, billing,
 * knowledge corpus and the web-app calculator modules (mastery / recruitment / training / health advice) are fakes.
 * REAL in these tests: `@riic/arknights-domain` blueprints/recipes/manual-operbox rules, its generated operator and
 * building-skill catalogs and English/pinyin alias tables, AI SDK 7 `tool()` and zod schemas.
 */
import catalogJson from "@riic/arknights-domain/generated/arkntools/operator-catalog.json" with { type: "json" };
import skillCatalogJson from "@riic/arknights-domain/generated/arkntools/building-skill-catalog.json" with { type: "json" };
import type { OperBoxEntry, SklandStatusSnapshot } from "@riic/arknights-domain/types";

import type {
  ArknightsToolContext, ArknightsToolDependencies, ArtifactPort, CatalogPort, DomainPort, KnowledgeSource, SolveBillingPort,
  SolverRunInput,
} from "../src/index.ts";

type RawSkill = { id: string; name: string; descriptionRich: string; tags: string[] };
const skills = skillCatalogJson as unknown as RawSkill[] | Record<string, RawSkill>;
const skillById = new Map<string, RawSkill>(
  (Array.isArray(skills) ? skills : Object.values(skills)).map((skill) => [skill.id, skill]),
);

/** Real generated data behind a minimal port (the real function bodies live in the web app). */
export const realCatalogPort: CatalogPort = {
  operators: (catalogJson as Array<{ id: string; name: string; rarity: number; buildingSkills: Array<{ id: string; elite: number; level: number }> }>)
    .map(({ id, name, rarity, buildingSkills }) => ({ id, name, rarity, buildingSkills })),
  buildingSkillCatalog: Object.fromEntries([...skillById.entries()].map(([id, skill]) => [id, { tags: skill.tags }])),
  operatorBuildingSkillList(operatorName) {
    const operator = (catalogJson as Array<{ name: string; buildingSkills: Array<{ id: string; elite: number; level: number }> }>)
      .find((entry) => entry.name === operatorName);
    return (operator?.buildingSkills ?? []).flatMap((ref) => {
      const skill = skillById.get(ref.id);
      return skill ? [{ id: skill.id, name: skill.name, description: skill.descriptionRich.replace(/<[^>]+>/g, ""), tags: skill.tags, elite: ref.elite, level: ref.level }] : [];
    });
  },
  operatorMatchesQuery(name, skillIds, needle, lookup, english, pinyin) {
    return name.toLowerCase().includes(needle)
      || english[name]?.toLowerCase() === needle
      || (pinyin[name] ?? []).some((value) => value.toLowerCase() === needle)
      || skillIds.some((id) => (lookup(id) as { name?: string } | undefined)?.name?.includes(needle));
  },
};

export const FULL_E2_SAMPLE: OperBoxEntry[] = [
  { id: "char_272_strong", name: "孑", elite: 2, level: 70, own: true, potential: 6, rarity: 4 },
  { id: "char_1013_chen2", name: "假日威龙陈", elite: 2, level: 90, own: true, potential: 1, rarity: 6 },
];

export function fakeSklandSnapshot(overrides: { layoutLabel?: string | null; operbox?: OperBoxEntry[] } = {}): SklandStatusSnapshot {
  return {
    player: { nickname: "博士甲", level: 120, sanity: { current: 100, max: 135 }, counts: { operators: 2 } },
    operbox: overrides.operbox ?? FULL_E2_SAMPLE,
    operators: [{ id: "char_272_strong", elite: 2, level: 70 }],
    infrastructure: { layoutLabel: overrides.layoutLabel ?? null, rooms: [{ key: "trading_1", group: "trading", level: 3, operators: [{ id: "char_272_strong", name: "孑" }] }] },
    warnings: [],
  } as unknown as SklandStatusSnapshot;
}

export interface Recorder {
  solverRuns: SolverRunInput[];
  saved: Array<{ userId: string; meta: Record<string, unknown>; session: Record<string, unknown>; conversationId?: string }>;
  charges: Array<{ userId: string; runId: string }>;
  refunds: string[];
  masteryCalls: Array<Record<string, unknown>>;
  healthExtractCalls: Array<Record<string, unknown>>;
  telemetry: Array<{ tool: string; failed: boolean }>;
}

export interface FakeOptions {
  skland?: "unbound" | SklandStatusSnapshot | Error;
  maaOperbox?: OperBoxEntry[] | null;
  savedPlanLabel?: string | null;
  artifacts?: Record<string, Awaited<ReturnType<ArtifactPort["load"]>>>;
  withBilling?: boolean;
  solverDelayMs?: number;
  solverFails?: boolean;
  knowledge?: KnowledgeSource;
  gameReport?: { days: unknown[]; createdAt: string } | null;
}

export const DOC_TITLES = [
  "- `docs/1-基础设定/资源体系/产出常数表.md`（常数）产出常数表",
  "- `docs/2-机制/搓玉.md` 搓玉 源石碎片 取舍",
  "- `docs/2-机制/无人机.md` 无人机 折算",
].join("\n");

export function memoryKnowledge(docs: Record<string, string> = {}): KnowledgeSource {
  const files: Record<string, string> = {
    "index/标题清单.md": DOC_TITLES,
    "index/消歧字典.json": JSON.stringify({
      normalized_keys: { 合成玉: "搓玉" },
      operator_aliases: { 老陈: { targets: ["假日威龙陈"] } },
      substring_warnings: [{ short: "陈", long: "假日威龙陈", resolution: "需要区分" }],
    }),
    "docs/2-机制/搓玉.md": "---\ntitle: 搓玉机制\n---\n# 搓玉\n正文",
    "docs/long.md": `# 长文\n${"a".repeat(20_000)}`,
    ...docs,
  };
  return {
    readIndex: async (file) => files[file]!,
    readDoc: async (path) => {
      const body = files[path];
      if (body === undefined) throw new Error("ENOENT: E:/secret/path");
      return body;
    },
    loadSkill: async (id) => {
      if (id !== "skill-1") throw new Error("该任务指引尚未启用。");
      return { id, title: "示例指引", content: "步骤" };
    },
  };
}

export function createFakes(options: FakeOptions = {}) {
  const rec: Recorder = { solverRuns: [], saved: [], charges: [], refunds: [], masteryCalls: [], healthExtractCalls: [], telemetry: [] };

  const domain: DomainPort = {
    mastery: {
      environments: { sami: { label: "萨米人数", max: 5 }, knights: { label: "骑士人数", max: 3 } },
      isSupportedTarget: () => true,
      normalizeBox: (box) => box,
      calculate: (input) => {
        rec.masteryCalls.push(input as unknown as Record<string, unknown>);
        return { simple: { totalSeconds: 7200, label: "simple" }, fast: { totalSeconds: 3600, label: "fast" } };
      },
      present: async (plan) => ({ totalTime: `${plan.totalSeconds / 3600}h`, instructions: [`plan:${String(plan.label)}`] }),
      observeEnvironment: () => ({ environment: { sami: 2 }, controlBonus: false, warning: "可能存在误差" }),
    },
    recruitment: {
      tags: [{ id: "t_senior", zh: "高级资深干员" }, { id: "t_medic", zh: "医疗干员" }, { id: "t_slow", zh: "减速" }],
      source: { name: "fake-recruitment-data" },
      calculate: (tagIds, minutes, personalPool) => [
        { tags: tagIds, minimumRarity: tagIds.includes("t_senior") ? 5 : 3, missingCount: personalPool ? 1 : undefined,
          operators: [{ id: "char_x", name: "测试干员", rarity: 5, ownership: personalPool ? "missing" : "unknown" }] },
        { tags: ["t_medic"], minimumRarity: 3, missingCount: 0, operators: [] },
      ].map((entry) => ({ ...entry, minutes })) as never,
    },
    training: {
      data: { operators: {}, items: {} },
      defaultGoal: () => { throw new Error("not used"); },
      calculate: () => { throw new Error("not used"); },
    },
    catalog: realCatalogPort,
    health: {
      extractInput: (input) => {
        rec.healthExtractCalls.push(input as unknown as Record<string, unknown>);
        return { inventory: { ok: Boolean(input.inventory) }, training: { n: input.operators?.items.length ?? 0 }, production: { days: input.report?.days.length ?? 0 } };
      },
      buildAdvice: (_health, holdsDurin) => ({ summary: { holdsDurin }, stock: "stock", production: "production", recommendation: "rec", notes: [] }),
      holdsDurinGroup: () => false,
    },
  };

  const sklandState = options.skland ?? "unbound";
  const store: Record<string, Awaited<ReturnType<ArtifactPort["load"]>>> = { ...options.artifacts };
  const deps: ArknightsToolDependencies = {
    domain,
    skland: {
      loadStatus: async () => {
        if (sklandState === "unbound") return null;
        if (sklandState instanceof Error) throw sklandState;
        return { snapshot: sklandState, dataOwnerTag: "owner-tag" };
      },
      loadInventory: async () => (sklandState === "unbound" ? null : { items: [{ id: "4001", count: 100 }] as never, fetchedAt: "2026-12-14T00:00:00Z" }),
    },
    workspace: {
      getMaaOperbox: async () => options.maaOperbox ?? null,
      getSampleOperbox: async () => ({ operbox: FULL_E2_SAMPLE, sourceName: "243 全精二示例" }),
      listSavedPlans: async () => ({
        plans: options.savedPlanLabel === undefined ? [] : [{ title: "旧排班", createdAt: "2026-12-01", calculationContext: { presetLabel: options.savedPlanLabel } }],
      }),
      latestGameReport: async () => options.gameReport ?? null,
    },
    solver: {
      runPlan: async (input) => {
        rec.solverRuns.push(input);
        if (options.solverDelayMs) await new Promise((resolve) => setTimeout(resolve, options.solverDelayMs));
        if (options.solverFails) throw new Error("solver exploded");
        return { raw: true };
      },
      toPublicPlan: () => ({
        schedule: { daily: { production: { pure_gold: 5000, lmd: 2500, equivalent_gold: 500 }, drone_production: { pure_gold: 500, lmd: 0 } } },
      }),
      projectPlan: () => ({ diagnosticId: "diag-1", plans: [] }),
    },
    artifacts: {
      save: async (userId, _plan, meta, session, conversationId) => {
        rec.saved.push({ userId, meta, session, conversationId });
        const id = "11111111-1111-4111-8111-111111111111";
        store[id] = {
          id, conversationId: conversationId ?? null, createdAt: new Date("2026-12-14T00:00:00Z"),
          plan: { diagnosticId: "diag-saved" }, meta: { layoutPreset: meta.layoutPreset }, session: { result: session.result },
        };
        return id;
      },
      load: async (id) => store[id] ?? null,
    },
    knowledge: { forContext: () => options.knowledge ?? memoryKnowledge() },
    solvePoints: 3,
    now: () => new Date("2026-12-14T00:00:00.000Z"),
    onToolCall: (event) => rec.telemetry.push({ tool: event.tool, failed: event.failed }),
  };
  if (options.withBilling) {
    const billing: SolveBillingPort = {
      charge: async (input) => { rec.charges.push(input); return { charged: 3, usageId: "usage-1", remainingPoints: 7 }; },
      refund: async (usageId) => { rec.refunds.push(usageId); },
    };
    deps.billing = billing;
  }
  if (options.solverDelayMs !== undefined) deps.solveTimeoutMs = 20;
  return { deps, rec };
}

export const baseCtx = (extra: Partial<ArknightsToolContext> = {}): ArknightsToolContext => ({ userId: "user-1", ...extra });

/** Executes an AI SDK tool the same way streamText would. Results are untyped on purpose (assertions inspect shapes). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function run(toolset: Record<string, unknown>, name: string, input: unknown): Promise<any> {
  const definition = toolset[name] as { execute?: (input: unknown, options: unknown) => Promise<unknown> } | undefined;
  if (!definition?.execute) throw new Error(`tool ${name} missing or has no execute`);
  return definition.execute(input, { toolCallId: `call-${name}`, messages: [] });
}
