import { tool } from "ai";
import { z } from "zod";
import { manualLevelFor, maxEliteForRarity } from "@riic/arknights-domain/manual-operbox";

import { inspectMasteryTarget, resolveAgentOperator } from "./operators.ts";
import { runtimeFor } from "./runtime.ts";
import type { ArknightsToolContext, ArknightsToolDependencies, ArknightsToolsetDefinition } from "./types.ts";

const EXPERIENCE_BOOKS = [
  { id: "2001", name: "初级作战记录", experience: 200 },
  { id: "2002", name: "中级作战记录", experience: 400 },
  { id: "2003", name: "高级作战记录", experience: 1_000 },
  { id: "2004", name: "特级作战记录", experience: 2_000 },
] as const;

export const CALCULATORS_RULES = `- 专精与公招直接调用对应计算工具，不需要先排班、诊断账号、检索知识库或套用排班配置确认流程。
- calculate_mastery：目标干员与目标等级明确就先调用，不要先确认默认参数；等级尚不明确时先 resolve_operator。当前/目标等级优先继承上下文（“那维娜呢”沿用 current/target，仅替换目标）；用户说“从专X开始”则 current=X；上下文也未给起始等级时 current=0。换人余量默认 1 分钟，用户指定值优先。中枢加成与六类环境人数由工具自动读取森空岛快照，模型不要自行填默认值覆盖；仅目标干员或目标等级无法确定时追问。目标未持有/持有未知/未精二时工具返回可计算警告，继续按精二前提计算并按 warnings 说明；教官使用原始干员池，示例池不得说成用户真实持有。
- 专精回复：先给方案、耗时和关键换人操作（保留减半启动/换人步骤），再按 settingsSources 简短汇报计算条件（起止专精、中枢加成、环境参数、换人余量、干员池来源）；默认参数是计算假设，不能说成读取到的基建状态；有自动读取时提示可能存在误差或延迟；收尾自然提醒“环境加成变化时可以重新计算”。后续调整只改用户指定项并重新计算。
- calculate_recruitment：用户给出一至五个词条就立即计算（有几个算几个，不先确认默认九小时）；完全没有词条时追问；词条无法识别或超过五个时澄清。最低星级以词条保留为前提，不代表概率；示例池的拥有状态未知，不据此推断缺失。当前没有截图 OCR 工具，只有截图时请用户提供文字词条。
- calculate_training：用户明确给出干员、目标精英阶段与等级时直接调用，不先查账号体检或库存分析；技能等级/专精/模组目标一并传入。森空岛数据不可用时说明原因并请用户先绑定，不把未知库存当成零；目标低于当前练度时说明森空岛当前值并按新目标重算。`;

export function createCalculatorTools(deps: ArknightsToolDependencies, ctx: ArknightsToolContext) {
  const runtime = runtimeFor(deps, ctx);
  const { mastery, recruitment, training } = deps.domain;
  const masteryEnvironmentShape = Object.fromEntries(Object.entries(mastery.environments).map(([key, config]) => [
    key, z.number().int().min(0).max(config.max ?? 10000).optional().describe(config.label),
  ]));
  const recruitmentTags = recruitment.tags.map((tag) => tag.zh) as [string, ...string[]];
  const trainingData = training.data;
  const experienceBooks = EXPERIENCE_BOOKS;

  return {
    calculate_mastery: tool({
      description: "专精训练计算：按当前账号干员池生成简单、快速两套教官与换人时间线，无需基建排班。干员池自动按森空岛→MAA→全精二示例兜底。targetOperator 可传用户给出的名称、简称或 ID，由工具查站内目录和现有别名；目标未持有、持有未知或未精二时仍按已获得且精二的前提计算，成功结果附带警告；教官按原始干员池的持有与练度筛选。歧义时返回候选供用户选择。未指定中枢与环境参数时自动读取森空岛快照；无快照中枢默认 +5%、环境默认 0，换人余量默认 1 分钟；环境值为实际进驻人数或对应点数。",
      inputSchema: z.object({
        targetOperator: z.string().trim().min(1).describe("目标干员名称、简称或 ID；由工具解析，多候选时请用户选择"),
        current: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional().describe("当前专精等级，省略从未专精（0）开始；用户说从专X开始时传 X"),
        target: z.union([z.literal(1), z.literal(2), z.literal(3)]).describe("目标专精等级，必须高于当前等级"),
        controlBonus: z.boolean().optional().describe("用户明确指定的中枢加成；省略自动读取，无快照默认开启"),
        bufferMinutes: z.number().min(0).max(1440).optional().describe("减半教官换人操作余量（分钟），默认 1"),
        environment: z.object(masteryEnvironmentShape).strict().optional().describe("仅传用户明确指定的环境参数；其余自动读取，未支持或无快照时为 0"),
      }).strict(),
      execute: async (input) => runtime.guard("calculate_mastery", input, async () => {
        const pool = await runtime.loadOperatorPool();
        const identity = await inspectMasteryTarget(runtime, pool, input.targetOperator);
        if ("error" in identity) return identity;
        const target = identity.operator;
        const keys = Object.keys(mastery.environments);
        const settings = {
          current: input.current ?? 0, target: input.target,
          controlBonus: input.controlBonus ?? pool.masteryEnvironment?.controlBonus ?? true, bufferMinutes: input.bufferMinutes ?? 1,
          environment: Object.fromEntries(keys.map((key) => [key, input.environment?.[key] ?? pool.masteryEnvironment?.environment[key] ?? 0])) as Record<string, number>,
        };
        const result = mastery.calculate({ operbox: pool.operbox, targetId: target.id, ...settings });
        const project = async (plan: typeof result.simple) => ({ ...plan, ...await mastery.present(plan) });
        return {
          source: pool.source, sourceName: pool.sourceName, isSample: pool.source === "sample",
          targetOperator: { id: target.id, name: target.name }, settings,
          targetStatus: { ownershipKnown: identity.ownershipKnown, own: identity.own, elite: identity.elite },
          warnings: identity.warnings, targetAssumptions: identity.targetAssumptions,
          environmentObservation: pool.masteryEnvironment ?? null,
          settingsSources: {
            controlBonus: input.controlBonus !== undefined ? "手动指定" : pool.masteryEnvironment ? "森空岛自动读取" : "默认值",
            environment: Object.fromEntries(keys.map((key) => [key, input.environment?.[key] !== undefined ? "手动指定" : pool.masteryEnvironment?.environment[key] !== undefined ? "森空岛自动读取" : "默认值"])),
          },
          simple: await project(result.simple), fast: await project(result.fast),
          savedSeconds: Math.max(0, result.simple.totalSeconds - result.fast.totalSeconds),
          assumptions: "按目标干员已获得且达到精二、教官心情充足、材料齐备、训练室等级满足要求计算；教官持有与练度采用所标明来源的原始干员池。环境加成需全程保持；暂不计算休息、武道秒专一和基建产能影响。",
        };
      }),
    }),
    calculate_training: tool({
      description: "干员养成资源计算：用户说出干员和目标精英阶段、等级后直接计算升级所需龙门币、经验、作战记录、晋升材料、仓库库存和缺口；森空岛数据自动作为当前练度和库存。可选传 targetSkillLevel、targetMasteries、targetModules 追加技能等级、专精、模组目标。名称有歧义时返回候选。库存或森空岛读取失败时说明原因，不将未知库存当作零。",
      inputSchema: z.object({
        operator: z.string().trim().min(1).describe("干员名称、别名或 ID"),
        targetElite: z.number().int().min(0).max(2).describe("目标精英阶段，0/1/2"),
        targetLevel: z.number().int().min(1).max(90).describe("目标等级"),
        targetSkillLevel: z.number().int().min(1).max(7).optional().describe("可选目标技能等级，1-7"),
        targetMasteries: z.array(z.object({
          skill: z.number().int().min(1).max(3).describe("第几个技能"),
          level: z.number().int().min(0).max(3).describe("目标专精等级，0-3"),
        }).strict()).max(3).optional().describe("可选各技能目标专精，例如 [{skill: 3, level: 3}]"),
        targetModules: z.array(z.object({
          module: z.string().trim().min(1).describe("模组名称或模组 ID"),
          level: z.number().int().min(1).max(3).describe("目标模组等级，1-3"),
        }).strict()).max(12).optional().describe("可选模组目标，例如 [{module: '模组名', level: 3}]"),
      }).strict(),
      execute: async (input) => runtime.guard("calculate_training", input, async () => {
        const resolution = await resolveAgentOperator(runtime, input.operator);
        if (resolution.status !== "resolved") {
          const candidates = resolution.candidates.map((operator) => ({ id: operator.id, name: operator.name }));
          if (resolution.status === "unknown") return { error: `站内目录未识别「${input.operator}」，请提供完整干员名或 ID。`, code: "identity_unknown", candidates };
          return { error: `请确认目标干员：${candidates.map((operator) => operator.name).join("、")}。`, code: "identity_ambiguous", candidates };
        }

        const identity = resolution.candidates[0]!;
        const operator = deps.domain.catalog.operators.find((entry) => entry.id === identity.id);
        const operatorTraining = trainingData.operators[identity.id];
        if (!operator || !operatorTraining) return { error: `「${identity.name}」暂无可用的养成成本数据。`, code: "calculation_unsupported" };
        const maxElite = maxEliteForRarity(operator.rarity);
        if (input.targetElite > maxElite) return { error: `${identity.name}最高可精英化至精${maxElite}。`, code: "invalid_target" };
        const maxLevel = manualLevelFor(operator.rarity, input.targetElite);
        if (input.targetLevel > maxLevel) return { error: `精${input.targetElite}最高等级为 ${maxLevel}。`, code: "invalid_target" };

        const resources = await runtime.loadTrainingResources();
        const status = resources.operators.find((entry) => entry.id === identity.id);
        const current = training.defaultGoal(
          { id: identity.id, rarity: operator.rarity },
          status ? { elite: status.elite, level: status.level, own: true } : { elite: 0, level: 1, own: false },
          status,
          operatorTraining.skills,
          operatorTraining.modules,
        );
        if (input.targetElite < current.currentElite
          || input.targetElite === current.currentElite && input.targetLevel < current.currentLevel) {
          return { error: `${identity.name}当前为精${current.currentElite} ${current.currentLevel}级，目标练度不能低于当前练度。`, code: "invalid_target" };
        }

        const goal = { ...current, targetElite: input.targetElite, targetLevel: input.targetLevel };
        if (input.targetSkillLevel !== undefined) {
          const maxSkillLevel = operatorTraining.skillLevels.length ? operatorTraining.skillLevels.length + 1 : 1;
          if (input.targetSkillLevel > maxSkillLevel) return { error: `${identity.name}技能等级上限为 ${maxSkillLevel}。`, code: "invalid_target" };
          if (input.targetSkillLevel < current.currentSkillLevel) return { error: `目标技能等级不能低于森空岛当前等级 ${current.currentSkillLevel}。`, code: "invalid_target" };
          goal.targetSkillLevel = input.targetSkillLevel;
        }
        for (const masteryTarget of input.targetMasteries ?? []) {
          const skill = operatorTraining.skills[masteryTarget.skill - 1];
          if (!skill) return { error: `${identity.name}没有第 ${masteryTarget.skill} 个可计算专精的技能。`, code: "invalid_target" };
          const currentLevel = current.currentMasteries[skill.id] ?? 0;
          if (masteryTarget.level > skill.masteries.length || masteryTarget.level < currentLevel) {
            return { error: `${identity.name}第 ${masteryTarget.skill} 个技能当前专精 ${currentLevel}，目标范围为 ${currentLevel}-${skill.masteries.length}。`, code: "invalid_target" };
          }
          goal.targetMasteries[skill.id] = masteryTarget.level;
        }
        const moduleWarnings: string[] = [];
        for (const requested of input.targetModules ?? []) {
          const query = requested.module.toLocaleLowerCase("zh-CN");
          const matches = operatorTraining.modules.filter((module) => module.id.toLocaleLowerCase("en-US") === query
            || module.name.toLocaleLowerCase("zh-CN") === query);
          if (matches.length !== 1) {
            return { error: matches.length ? `模组「${requested.module}」不唯一，请使用模组 ID。` : `「${identity.name}」没有名为「${requested.module}」的模组。`, code: "invalid_target" };
          }
          const module = matches[0]!;
          const maxModuleLevel = Math.max(0, ...Object.keys(module.costs).map(Number).filter(Number.isFinite));
          const currentLevel = current.currentModules[module.id] ?? 0;
          if (requested.level > maxModuleLevel || requested.level < currentLevel) {
            return { error: `模组「${module.name}」当前等级为 ${currentLevel}，最高等级为 ${maxModuleLevel}。`, code: "invalid_target" };
          }
          goal.targetModules[module.id] = requested.level;
          if (input.targetElite < 2 || input.targetLevel < module.unlockLevel) {
            moduleWarnings.push(`模组「${module.name}」需精二且达到 ${module.unlockLevel} 级才能解锁。`);
          }
        }

        const inventory = Object.fromEntries(resources.inventory.map((item) => [item.id, item.count]));
        const result = training.calculate({
          goals: [goal],
          operators: [{ id: identity.id, rarity: operator.rarity }],
          data: trainingData,
          inventory,
        });
        const shortagesById = new Map(result.shortages.map((item) => [item.id, item]));
        const materials = Object.entries(result.requirements).map(([id, required]) => ({
          id,
          name: trainingData.items[id]?.name ?? id,
          required,
          stock: inventory[id] ?? 0,
          shortageAfterCrafting: shortagesById.get(id)?.missing ?? 0,
          craftBatches: result.crafts.find((craft) => craft.id === id)?.count ?? 0,
        }));
        return {
          operator: { id: identity.id, name: identity.name, rarity: operator.rarity },
          source: resources.sourceName,
          inventoryFetchedAt: resources.fetchedAt,
          owned: Boolean(status),
          current: {
            elite: current.currentElite,
            level: current.currentLevel,
            skillLevel: current.currentSkillLevel,
            masteries: Object.entries(current.currentMasteries).map(([skillId, level]) => ({ skillId, level })),
            modules: Object.entries(current.currentModules).map(([moduleId, level]) => ({
              moduleId,
              name: operatorTraining.modules.find((module) => module.id === moduleId)?.name ?? moduleId,
              level,
            })),
          },
          target: {
            elite: goal.targetElite,
            level: goal.targetLevel,
            skillLevel: goal.targetSkillLevel,
            masteries: Object.entries(goal.targetMasteries).map(([skillId, level]) => ({ skillId, level })),
            modules: Object.entries(goal.targetModules).map(([moduleId, level]) => ({ moduleId, level })),
          },
          lmd: {
            required: result.lmd,
            stock: result.lmdStock,
            stockWithGoldBars: result.lmdStockWithGoldBars,
            missing: result.lmdMissing,
          },
          experience: {
            required: result.experience,
            stock: result.experienceStock,
            missing: result.experienceMissing,
            missingBookEquivalent: result.experienceBooksEquivalent,
            books: experienceBooks.map((book) => ({ ...book, count: inventory[book.id] ?? 0 })),
          },
          materials,
          crafts: result.crafts,
          materialShortages: result.shortages,
          hasInventoryShortage: result.lmdMissing > 0 || result.experienceMissing > 0 || result.shortages.length > 0,
          warnings: [
            ...(!status ? [`森空岛当前干员池未持有「${identity.name}」，按精0 1级作为起点计算。`] : []),
            ...moduleWarnings,
          ],
          assumptions: "库存取自当前森空岛角色；赤金按每个 500 龙门币计入可兑换余额，经验缺口以 2000 点特级作战记录折算。高阶材料优先使用库存，剩余部分按游戏内加工配方拆解。",
        };
      }),
    }),
    calculate_recruitment: tool({
      description: "公招词条计算：用户附带一至五个词条时直接计算，有几个执行几个，不要求补齐五个；完全没有词条时追问。枚举一至三个词条组合，返回最低星级与候选干员。默认九小时。自动获取干员池，全精二示例仅作兜底，示例不用于判断个人缺失。结果以有效词条全部保留为前提，不代表抽取概率。",
      inputSchema: z.object({
        tags: z.array(z.enum(recruitmentTags)).min(1).max(5).describe("公招界面词条名称"),
        minutes: z.number().int().min(60).max(540).multipleOf(10).optional().describe("招聘分钟数，默认 540"),
        fourStarOnly: z.boolean().optional().describe("仅显示最低四星的组合"),
        missingOnly: z.boolean().optional().describe("仅显示包含未拥有干员的组合；示例池时不启用"),
      }).strict(),
      execute: async (input) => runtime.guard("calculate_recruitment", input, async () => {
        const pool = await runtime.loadOperatorPool();
        const minutes = input.minutes ?? 540;
        const tags = [...new Set(input.tags)].map((name) => recruitment.tags.find((tag) => tag.zh === name)!.id);
        const personalPool = pool.source === "sample" ? null : pool.operbox;
        const results = recruitment.calculate(tags, minutes, personalPool).filter((result) =>
          (!input.fourStarOnly || result.minimumRarity >= 4) && (!input.missingOnly || personalPool === null || (result.missingCount ?? 0) > 0));
        return {
          source: pool.source, sourceName: pool.sourceName, isSample: pool.source === "sample",
          minutes, ownershipKnown: personalPool !== null, missingFilterApplied: !!input.missingOnly && personalPool !== null,
          dataSource: recruitment.source,
          assumptions: "最低星级以有效词条全部保留为前提，不代表抽取概率；示例干员池不用于判断个人已拥有或缺失。",
          results: results.map((result) => ({
            tags: result.tags.map((id) => recruitment.tags.find((tag) => tag.id === id)!.zh),
            minimumRarity: result.minimumRarity, missingCount: result.missingCount,
            operators: result.operators.map(({ id, name, rarity, ownership }) => ({ id, name, rarity, ownership })),
          })),
        };
      }),
    }),
  };
}

export function createCalculatorsToolset(deps: ArknightsToolDependencies): ArknightsToolsetDefinition {
  return {
    id: "calculators",
    description: "专精训练、干员养成资源、公招词条计算",
    rulePrompt: CALCULATORS_RULES,
    activation: {
      keywords: ["专精", "公招", "词条", "养成", "升级", "精二", "精英", "晋升", "材料", "招募", /专[一二三123]/],
      pages: ["training-planner"],
    },
    createTools: (ctx) => createCalculatorTools(deps, ctx),
  };
}
