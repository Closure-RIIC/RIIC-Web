import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import type { OperBoxEntry, PlanApiResponse } from "@riic/arknights-domain/types";
import {
  SOLVER_HTTP_CONTRACT_VERSION,
  type BoxProfile,
  type ContractScheduleModel,
  type ScheduleExportRequest,
  type ScheduleExportResponse,
} from "@riic/contracts/solver-http";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { defaultMcpApiPolicy, MCP_TOOL_NAMES } from "../../mcp-policy.ts";
import {
  getMcpToolDefinition,
  listPublicMcpToolDescriptors,
  type McpToolDependencies,
} from "./tools.ts";

const sampleOperboxFixture = JSON.parse(
  await readFile(new URL("../../../../../fixtures/operbox_full_e2.json", import.meta.url), "utf8"),
) as OperBoxEntry[];

const customOperbox: OperBoxEntry[] = [
  { id: "char_172_svrash", name: "银灰", elite: 2, level: 90, own: true, potential: 1, rarity: 6 },
  { id: "char_103_angel", name: "能天使", elite: 2, level: 90, own: true, potential: 1, rarity: 6 },
  { id: "char_140_whitew", name: "拉普兰德", elite: 2, level: 80, own: true, potential: 1, rarity: 5 },
  { id: "char_102_texas", name: "德克萨斯", elite: 2, level: 80, own: true, potential: 1, rarity: 5 },
];

function makeDeps(overrides: Partial<McpToolDependencies> = {}): McpToolDependencies {
  return {
    getMaaOperbox: async () => null,
    getSampleOperbox: async () => ({ operbox: sampleOperboxFixture, sourceName: "全精二示例干员池" }),
    listSavedPlans: async () => ({ plans: [] }),
    latestLocalGameReport: async () => null,
    getResources: async () => undefined,
    runPlan: async () => {
      throw new Error("unexpected runPlan call");
    },
    exportSchedule: async () => {
      throw new Error("unexpected exportSchedule call");
    },
    ...overrides,
  };
}

test("listPublicMcpToolDescriptors exports JSON Schema for enabled tools and hides disabled ones", () => {
  const policy = defaultMcpApiPolicy({});
  const all = listPublicMcpToolDescriptors(policy);
  assert.equal(all.version, "v1");
  assert.equal(all.tools.length, MCP_TOOL_NAMES.length);
  for (const descriptor of all.tools) {
    assert.equal(typeof descriptor.description, "string");
    assert.equal((descriptor.inputSchema as { type?: unknown }).type, "object");
    assert.equal("$schema" in descriptor.inputSchema, false);
    assert.equal(descriptor.limits.maxConcurrentPerUser >= 1, true);
    assert.equal(descriptor.limits.rateLimitCount >= 1, true);
    assert.equal(descriptor.limits.rateLimitWindowSeconds >= 1, true);
  }

  policy.tools.solve_schedule.enabled = false;
  policy.tools.calculate_mastery.points = 0.25;
  policy.tools.calculate_mastery.maxConcurrentPerUser = 3;
  policy.tools.calculate_mastery.rateLimitCount = 45;
  const filtered = listPublicMcpToolDescriptors(policy);
  assert.equal(filtered.tools.some((tool) => tool.name === "solve_schedule"), false);
  const masteryDesc = filtered.tools.find((tool) => tool.name === "calculate_mastery");
  assert.equal(masteryDesc?.pricing.points, 0.25);
  assert.equal(masteryDesc?.limits.maxConcurrentPerUser, 3);
  assert.equal(masteryDesc?.limits.rateLimitCount, 45);
});

test("query_skills, calculate_recruitment, calculate_mastery, and analyze_daily_production run cleanly without Skland cookies", async () => {
  const deps = makeDeps();
  const ctx = { userId: "user-1", requestId: "req-1", deps };

  const skills = await getMcpToolDefinition("query_skills").execute({ query: "能天使" }, ctx);
  assert.equal(Number(skills.matchedCount) > 0, true);

  const recruit = await getMcpToolDefinition("calculate_recruitment").execute(
    { tags: ["资深干员"], operbox: customOperbox },
    ctx,
  );
  assert.equal(recruit.source, "custom");
  assert.equal(recruit.ownershipKnown, true);
  assert.equal(Array.isArray(recruit.results), true);

  const mastery = await getMcpToolDefinition("calculate_mastery").execute(
    { targetOperator: "银灰", current: 0, target: 3, operbox: customOperbox },
    ctx,
  );
  assert.equal(mastery.source, "custom");
  assert.equal((mastery.targetOperator as { name: string }).name, "银灰");
  assert.equal(typeof (mastery.simple as { totalTime?: unknown }).totalTime, "string");

  const daily = await getMcpToolDefinition("analyze_daily_production").execute(
    {
      reportDays: [
        { lmd: 45000, goldValue: 45000, experience: 55000 },
        { lmd: 46000, goldValue: 45500, experience: 56000 },
        { lmd: 44000, goldValue: 44500, experience: 54000 },
      ],
    },
    ctx,
  );
  assert.equal((daily.dataSources as { report: { available: boolean } }).report.available, true);
});

test("solve_schedule validates box sources before execution, strips workbenchSession, and honors includeMaa", async () => {
  const fakeProfile: BoxProfile = {
    schema_version: 2,
    layout_label: "243",
    operbox_label: "自定义传入干员池",
    baseline_label: "baseline",
    rotation_profile: "abc_12_12_12",
    summary: {
      owned: 4,
      tier_up_owned: 4,
      trade_pool_ready: 2,
      manufacture_pool_ready: 2,
    },
    domains: [],
    flags: [],
    narration_hints: [],
    actions: [],
    rotation: {
      daily_trade_efficiency: 1.2,
      daily_manufacture_efficiency: 1.5,
      daily_power_efficiency: 0.4,
    },
    baseline_rotation: {
      daily_trade_efficiency: 1.0,
      daily_manufacture_efficiency: 1.0,
      daily_power_efficiency: 0.4,
    },
  };

  const fakeSchedule: ContractScheduleModel = {
    rotation_mode: "timed",
    profile_key: "abc_12_12_12",
    execution_complete: true,
    daily_is_estimate: false,
    schedule_mode: "sequential",
    start_time: "08:00",
    warnings: [{ code: "demo_warning", message: "示例告警" }],
    drone_accounting: {
      per_shift: [],
      total_lmd_per_day: 0,
      total_pure_gold_per_day: 0,
      total_battle_records_per_day: 0,
    },
    daily: {
      trade: 1.2,
      manufacture: 1.5,
      power: 0.4,
      production: {
        lmd: 42000,
        pure_gold: 38000,
        battle_records: 50000,
        originium_shards: 0,
        orundum: 0,
      },
    },
    shifts: [
      {
        index: 0,
        name: "班次 1",
        duration_hours: 12,
        efficiencies: {
          trade_efficiency: 1.2,
          manufacture_efficiency: 1.5,
          power_efficiency: 0.4,
          weighted_trade: 0.4,
          weighted_manufacture: 0.5,
          weighted_power: 0.13,
        },
        events: {},
        rooms: [
          {
            room_id: "control",
            facility: "control_center",
            level: 5,
            slots: [{ operator: "银灰", is_locked: false }],
          },
        ],
      },
      {
        index: 1,
        name: "班次 2",
        duration_hours: 12,
        efficiencies: {
          trade_efficiency: 1.2,
          manufacture_efficiency: 1.5,
          power_efficiency: 0.4,
          weighted_trade: 0.4,
          weighted_manufacture: 0.5,
          weighted_power: 0.13,
        },
        events: {},
        rooms: [
          {
            room_id: "control",
            facility: "control_center",
            level: 5,
            slots: [{ operator: "能天使", is_locked: false }],
          },
        ],
      },
      {
        index: 2,
        name: "班次 3",
        duration_hours: 12,
        efficiencies: {
          trade_efficiency: 1.2,
          manufacture_efficiency: 1.5,
          power_efficiency: 0.4,
          weighted_trade: 0.4,
          weighted_manufacture: 0.5,
          weighted_power: 0.13,
        },
        events: {},
        rooms: [
          {
            room_id: "control",
            facility: "control_center",
            level: 5,
            slots: [{ operator: "德克萨斯", is_locked: false }],
          },
        ],
      },
    ],
  };

  const fakePlanResponse: PlanApiResponse = {
    success: true,
    contractVersion: SOLVER_HTTP_CONTRACT_VERSION,
    durationMs: 1200,
    runId: "run-123",
    profileJson: fakeProfile,
    scheduleJson: fakeSchedule,
  };

  const exportCalls: ScheduleExportRequest[] = [];
  const fakeExportResponse: ScheduleExportResponse = {
    target_format: "maa",
    lossy_notes: ["示例导出提示"],
    maa_document: {
      title: "可露希尔基建终端 243",
      description: "自动生成",
      plans: [
        {
          name: "班次 1",
          description: "",
          Fiammetta: { enable: false, order: "pre", target: "" },
          rooms: {
            control: [{ operators: ["银灰"], skip: false, sort: false, private_field: "strip_me" } as unknown as { operators: string[]; skip: boolean; sort: boolean }],
          },
        },
      ],
    },
  };

  const solveTool = getMcpToolDefinition("solve_schedule");
  const ctx = {
    userId: "user-1",
    requestId: "req-solve",
    deps: makeDeps({
      runPlan: async () => fakePlanResponse,
      exportSchedule: async (req) => {
        exportCalls.push(req);
        return fakeExportResponse;
      },
    }),
  };

  // Explicit boxSource=maa without cloud MAA must fail during prepare (before billing).
  await assert.rejects(
    () => solveTool.prepare!({ boxSource: "maa" }, ctx),
    /云端工作区没有可用的 MAA/,
  );

  // Invalid custom operbox rarity must fail during prepare (before billing).
  await assert.rejects(
    () => solveTool.prepare!({
      operbox: [{ id: "char_172_svrash", name: "银灰", elite: 2, level: 90, own: true, potential: 1, rarity: 3 }],
    }, ctx),
    /rarity/,
  );

  // Valid custom operbox without includeMaa omits maa and workbenchSession, and preserves warnings.
  const preparedNoMaa = await solveTool.prepare!({ operbox: customOperbox, layoutPreset: "243" }, ctx);
  const outNoMaa = await solveTool.execute(preparedNoMaa, ctx);
  assert.equal(outNoMaa.solved, true);
  assert.equal("workbenchSession" in outNoMaa, false);
  assert.equal("maa" in outNoMaa, false);
  assert.equal(exportCalls.length, 0);
  assert.deepEqual(outNoMaa.warnings, [{ code: "demo_warning", message: "示例告警" }]);

  // includeMaa=true exports via upstream ScheduleExport contract, strips unknown fields, and keeps lossy_notes.
  const preparedWithMaa = await solveTool.prepare!({ operbox: customOperbox, layoutPreset: "243", includeMaa: true }, ctx);
  const outWithMaa = await solveTool.execute(preparedWithMaa, ctx);
  assert.equal(exportCalls.length, 1);
  assert.equal(exportCalls[0]?.target_format, "maa");
  assert.equal(exportCalls[0]?.source_kind, "calculator");
  assert.equal(typeof outWithMaa.maa, "object");
  assert.equal("workbenchSession" in outWithMaa, false);
  assert.match(String((outWithMaa.maa as { title?: string }).title), /可露希尔基建终端/);
  const controlSlot = ((outWithMaa.maa as { plans: Array<{ rooms: { control?: Array<Record<string, unknown>> } }> }).plans[0]?.rooms.control?.[0]) ?? {};
  assert.equal("private_field" in controlSlot, false);
  assert.deepEqual(outWithMaa.maaLossyNotes, ["示例导出提示"]);
});

test("C2 regression: kb_read, load_agent_skill, and solve_schedule map client errors to 400/404/422 instead of 503", async () => {
  const kbRead = getMcpToolDefinition("kb_read");
  const loadSkill = getMcpToolDefinition("load_agent_skill");
  const solveTool = getMcpToolDefinition("solve_schedule");

  const fakeResources = {
    version: 1,
    skills: [],
    knowledgeFiles: {
      "docs/1-基础设定/README.md": "# 基础设定\n内容",
    },
    knowledgeRules: "",
  } as unknown as NonNullable<Awaited<ReturnType<McpToolDependencies["getResources"]>>>;

  const ctx = {
    userId: "user-c2",
    requestId: "req-c2",
    deps: makeDeps({
      getResources: async () => fakeResources,
      getMaaOperbox: async () => { throw new Error("cloud workspace unavailable"); },
    }),
  };

  // Traversal & non-.md paths return 400 AIC-REQ-1001.
  await assert.rejects(
    () => kbRead.prepare!({ path: "../../.env.local" }, ctx),
    (err: unknown) => err instanceof PublicApiError && err.code === "AIC-REQ-1001" && err.status === 400,
  );
  await assert.rejects(
    () => kbRead.prepare!({ path: "docs/nonexistent.txt" }, ctx),
    (err: unknown) => err instanceof PublicApiError && err.code === "AIC-REQ-1001" && err.status === 400,
  );

  // Missing .md file returns 404 AIC-DATA-8004 (not 503).
  await assert.rejects(
    () => kbRead.execute({ path: "docs/missing.md" }, ctx),
    (err: unknown) => err instanceof PublicApiError && err.code === "AIC-DATA-8004" && err.status === 404,
  );

  // Unenabled / unknown skill ID returns 404 AIC-DATA-8004 (not 503).
  await assert.rejects(
    () => loadSkill.execute({ id: "missing_skill_0" }, ctx),
    (err: unknown) => err instanceof PublicApiError && err.code === "AIC-DATA-8004" && err.status === 404,
  );

  // Explicit boxSource=maa when getMaaOperbox throws returns 422 AIC-BOX-1101 (not 503).
  await assert.rejects(
    () => solveTool.prepare!({ boxSource: "maa" }, ctx),
    (err: unknown) => err instanceof PublicApiError && err.code === "AIC-BOX-1101" && err.status === 422,
  );
});
