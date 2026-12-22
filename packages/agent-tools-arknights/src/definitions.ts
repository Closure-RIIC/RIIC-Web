import { z } from "zod";

const archiveUid = z.string().regex(/^\d{4,20}$/).optional()
  .describe("默认查询当前角色。仅在用户明确指定角色 UID 时填写，缺少归档时不要自行换号。");
const archiveDate = z.iso.date().optional();

const scheduleFields = {
  layoutPreset: z.enum(["243", "153", "333", "252", "342"]).optional().describe("布局预设：贸易/制造/发电站数量。省略则自动推断（游戏内布局 → 最近排班 → 默认 243）"),
  boxSource: z.enum(["skland", "maa", "sample"]).optional().describe("干员数据来源：skland=用户森空岛同步，maa=最近上传的 MAA 文件，sample=全精二示例干员池。省略则按森空岛 → MAA → 示例干员池的顺序选择"),
  scene: z.enum(["balanced", "orundum", "money"]).optional().describe("场景默认配方：balanced=常规（沿用布局默认配方）、orundum=搓玉（仅 243/333/342 默认配齐碎片线+贸易线两条；153/252 无搓玉默认，沿用布局默认配方且不含碎片线）、money=纯产钱（全贸易站龙门商法+全制造站赤金）。用户提到搓玉/合成玉必选 orundum；提到纯产钱/产龙门币必选 money。省略为 balanced"),
  rotation: z.enum(["single_24", "abc_12_6_6", "abc_12_12_12", "main_backup_12_12"]).optional().describe(
    "换班节奏：single_24=单班不换（单班 24 小时）、abc_12_12_12=一天两换（三班 12/12/12 小时，默认）、abc_12_6_6=一天三换（三班 12/6/6 小时）、main_backup_12_12=主备轮换（两班 12/12 小时）。省略为 abc_12_12_12"
  ),
  manufactureRecipes: z.array(z.enum(["gold", "battle_record", "originium"])).max(5).optional().describe(
    "制造站配方，按制造站顺序给定：gold=贵金属（产赤金）、battle_record=作战记录（产经验）、originium=源石碎片（搓玉用）。省略时按场景取默认：balanced 沿用布局默认配方（243 为 2 赤金＋2 作战记录）、money 全部产赤金、orundum 仅 243/333/342 有搓玉默认（依次为 2 赤金＋1 作战记录＋1 源石碎片、2 赤金＋1 源石碎片、3 赤金＋1 源石碎片；153/252 沿用布局默认配方、不含碎片线，需搓玉时必须显式传入）。"
  ),
  tradeOrders: z.array(z.enum(["gold", "originium"])).max(3).optional().describe(
    "贸易站订单，按贸易站顺序给定：gold=龙门商法（订单产龙门币）、originium=开采协力（提交源石碎片换合成玉）。搓玉必须至少一座贸易站设为 originium，否则碎片换不成玉。243 布局示例：[\"originium\",\"gold\"]。注意 Lv.3 贸易站才能用开采协力；等级不足 3 的贸易站会保持原订单且不报错，调用后需核对返回的 tradeOrders 确认已生效。省略则按场景或预设。"
  ),
  fiammettaEnable: z.boolean().optional().describe("是否启用菲亚梅塔换班加成，默认 false"),
};

export const definitions = {
  get_gacha_summary: {
    description: "读取已保存的抽卡归档，总结抽数、折合合成玉、欧非、各池型统计、歪率、成就、近期六星及当前各组保底和下抽六星概率。查指定干员或卡池明细用 query_gacha_records。",
    inputSchema: z.object({
      uid: archiveUid,
      timeRange: z.enum(["all", "30d", "90d", "180d", "365d"]).optional()
        .describe("统计范围，默认全部。当前垫抽和下抽概率始终按完整归档计算"),
    }).strict(),
  },
  query_gacha_records: {
    description: "检索已保存的寻访记录，查某干员花了多少抽、哪些六星歪了或某池抽数。按卡池汇总或按六星出货分页，查当前保底用 get_gacha_summary。",
    inputSchema: z.object({
      uid: archiveUid,
      groupBy: z.enum(["pool", "six_star_pulls"]).optional()
        .describe("默认 six_star_pulls 返回六星明细和池内间隔。pool 汇总命中卡池在日期范围内的全部抽数"),
      poolKind: z.enum(["limited", "standard", "classic", "linkage", "other"]).optional()
        .describe("限定（含联动）、标准、中坚、仅联动、其他"),
      poolQuery: z.string().trim().min(1).max(80).optional().describe("卡池名称或 poolId 关键词"),
      operatorName: z.string().trim().min(1).max(60).optional().describe("六星干员名称或 ID"),
      onlyOffBanner: z.boolean().optional().describe("仅歪卡。指定干员时要求该干员为非当期 UP 六星"),
      fromDate: archiveDate.describe("起始日期（含，北京时间 YYYY-MM-DD）"),
      toDate: archiveDate.describe("结束日期（含，北京时间 YYYY-MM-DD）"),
      limit: z.number().int().min(1).max(50).optional().describe("默认 20，最大 50"),
      offset: z.number().int().min(0).optional().describe("分页偏移，默认 0"),
    }).strict(),
  },
  diagnose_account: ({
    description:
        "账号诊断：查看当前用户的森空岛绑定状态、干员池概览（总数、精二数、稀有度分布、精二六星名单）、当前游戏内基建布局、最近保存的排班。可通过 operators 精确查询指定干员的 own/elite/level；示例池个人状态为未知。判断个人持有与练度时使用。",
    inputSchema: z.object({ operators: z.array(z.string().min(1)).max(30).optional().describe("需要核对的干员规范名或 id") }).strict()
  }),
  preview_solve_defaults: ({
    description:
        "排班配置预览：返回简化指令下 solve_schedule 将自动采用的默认配置（布局预设及推断来源、干员来源、换班节奏、菲亚梅塔、按场景的制造配方与贸易订单）。用户说「帮我排个班」「帮我搓玉」「纯产钱」这类没说全布局/换班/菲亚梅塔/产物的请求时，先调用本工具，把配置报给博士确认，确认后再调 solve_schedule。scene 选 orundum（搓玉）或 money（产钱）可预览对应场景默认配方。本工具只读配置，不占求解器算力。",
    inputSchema: z.object(scheduleFields).strict()
  }),
  solve_schedule: ({
    description:
        "排班求解：用户已给全配置、或已通过 preview_solve_defaults 报默认配置并经博士确认后调用。用户提出调整时仅改指定项，沿用其余配置。不用于收益咨询。此次调用生成待确认的求解任务，用户点击确认后才执行，收到 confirmationRequired 后停止调用工具。153/252 搓玉需显式指定制造配方和贸易订单。",
    inputSchema: z.object(scheduleFields)
  }),
  query_skills: ({
    description: "基建技能查询：按干员名或 id、技能名、关键词或标签查询技能所属干员、游戏基建技能原文、标签与解锁练度；不判断用户个人是否持有。返回后固定用 kb_route 定位隐性释义并 kb_read 阅读相关正文；组合用法按需继续读取。",
    inputSchema: z.object({
        query: z.string().min(1).describe("干员名或 id、技能名或效果关键词，如 孑 订单效率 赤金 生产力"),
        tag: z.string().optional().describe("可选标签过滤，如 生产力 订单效率 心情消耗"),
        limit: z.number().int().min(1).max(30).optional().describe("返回条数上限，默认 12"),
      })
  }),
  load_agent_skill: ({
    description: "按 id 加载已启用任务指引；可按复杂请求自主组合，简单排班/专精/公招无需加载。指引是取证流程，不是事实来源。也可传入 id=group:calculators（养成/专精/公招）、group:account-health（账号/产出/抽卡）、group:schedule-workflow（排班）、group:knowledge-rag（知识库）启用对应工具。",
    inputSchema: z.object({ id: z.string().min(1) }).strict()
  }),
  kb_route: ({
    description:
        "知识库导诊：把用户问题转成关键词，返回基建知识库（RIIC-knowledge）中最相关的候选文档路径列表。用于机制解释、数值出处、版本结论、搓玉取舍等知识性内容。技能类问题先查 query_skills 拿效果原文；所有技能问题都用本工具定位隐性释义并 kb_read 阅读相关正文；用法与组合按需继续读。成功检索无特殊释义时正常按原文回答，不汇报检索过程。排班求解、账号诊断等纯操作请求不经过本工具。",
    inputSchema: z.object({
        question: z.string().min(1).describe("用户的问题或主题关键词，如 搓玉 源石碎片 无人机折算"),
      })
  }),
  kb_read: ({
    description: "读取知识库文档正文（markdown）。path 使用 kb_route、已加载任务指引或已读正文引用的 docs 相对路径；超长文档返回 nextOffset，可用 offset 继续读取，避免遗漏后续条件。",
    inputSchema: z.object({
        path: z.string().min(1).describe("知识库内相对路径，如 docs/1-基础设定/资源体系/产出常数表.md"),
        offset: z.number().int().min(0).optional().describe("续读时使用上次 nextOffset"),
      })
  }),
  resolve_operator: ({
    description: "轻量查询站内干员身份和专精资格，复用目录、干员别名及当前干员池，不查询技能机制。目标等级尚不明确时先用它核实身份；等级已明确可直接 calculate_mastery。歧义返回候选供用户选择，示例池不代表个人持有。",
    inputSchema: z.object({ query: z.string().trim().min(1) }).strict()
  }),
  calculate_mastery: (MASTERY_ENVIRONMENTS: Record<string,{label:string;max?:number}>) => ({
    description: "专精训练计算：按当前账号干员池生成简单、快速两套教官与换人时间线，无需基建排班。干员池自动按森空岛→MAA→全精二示例兜底。targetOperator 可传用户给出的名称、简称或 ID，由工具查站内目录和现有别名；目标未持有、持有未知或未精二时仍按已获得且精二的前提计算，成功结果附带警告；教官按原始干员池的持有与练度筛选。歧义时返回候选供用户选择。未指定中枢与环境参数时自动读取森空岛快照；无快照中枢默认 +5%、环境默认 0，换人余量默认 1 分钟；环境值为实际进驻人数或对应点数。",
    inputSchema: z.object({
        targetOperator: z.string().trim().min(1).describe("目标干员名称、简称或 ID；由工具解析，多候选时请用户选择"),
        current: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional().describe("当前专精等级，省略从未专精（0）开始；用户说从专X开始时传 X"),
        target: z.union([z.literal(1), z.literal(2), z.literal(3)]).describe("目标专精等级，必须高于当前等级"),
        controlBonus: z.boolean().optional().describe("用户明确指定的中枢加成；省略自动读取，无快照默认开启"),
        bufferMinutes: z.number().min(0).max(1440).optional().describe("减半教官换人操作余量（分钟），默认 1"),
        environment: z.object(Object.fromEntries(Object.entries(MASTERY_ENVIRONMENTS).map(([key, config]) => [
          key, z.number().int().min(0).max(config.max ?? 10000).optional().describe(config.label),
        ]))).strict().optional().describe("仅传用户明确指定的环境参数；其余自动读取，未支持或无快照时为 0"),
      }).strict()
  }),
  calculate_training: ({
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
      }).strict()
  }),
  calculate_recruitment: (RECRUITMENT_TAGS: readonly {zh:string}[]) => ({
    description: "公招词条计算：用户附带一至五个词条时直接计算，有几个执行几个，不要求补齐五个；完全没有词条时追问。枚举一至三个词条组合，返回最低星级与候选干员。默认九小时。自动获取干员池，全精二示例仅作兜底，示例不用于判断个人缺失。结果以有效词条全部保留为前提，不代表抽取概率。",
    inputSchema: z.object({
        tags: z.array(z.enum(RECRUITMENT_TAGS.map((tag) => tag.zh))).min(1).max(5).describe("公招界面词条名称"),
        minutes: z.number().int().min(60).max(540).multipleOf(10).optional().describe("招聘分钟数，默认 540"),
        fourStarOnly: z.boolean().optional().describe("仅显示最低四星的组合"),
        missingOnly: z.boolean().optional().describe("仅显示包含未拥有干员的组合；示例池时不启用"),
      }).strict()
  }),
  analyze_stock_and_training: ({
    description:
        "资源库存与培养画像：读取森空岛库存（龙门币、四档作战记录折算经验、赤金枚数、含黄票阶梯兑换与源石折算的可用常规抽数、库存钱书比），并按干员池全部精二干员的实际消耗推测钱书需求比（纯等级与含模组两种），给出库存缺口与赤金盈余判断；培养画像含分星级持有/精二/模组统计。干员池按森空岛→MAA→示例兜底，示例池不用于个人需求比；库存读不到时返回原因，不按零库存计算。查绑定状态、干员持有或当前布局用 diagnose_account；查日产出用 analyze_daily_production；要布局推荐用 diagnose_account_health。",
    inputSchema: z.object({}).strict()
  }),
  analyze_daily_production: <R extends z.ZodType>(reportDaySchema:R) => ({
    description:
        "基建三日报表与日产出计算：未提供 reportDays 时读取账号体检页已保存的三日报表；用户在对话中口述数字时传入 reportDays 覆盖已保存数据（贵金属按价值口径，只有赤金枚数时先乘 500；未采集合成玉按 0 计入可省略）。输出产能指数与档位（低于 9 万不及格 / 9~10 万合格 / 10~11 万良好 / 11 万以上优秀，缺贵金属数据时降级为钱书和判读）、基建生产与含基建外获取的综合钱书比、赤金每日净盈亏与库存耗尽预测、钱书按需求比的每日净流（净流方向需库存与培养画像数据）。查库存与培养画像用 analyze_stock_and_training；要布局推荐用 diagnose_account_health。",
    inputSchema: z.object({
        reportDays: z.array(reportDaySchema).length(3).optional().describe("用户口述的三日报表数值（最旧在前），提供时覆盖已保存报表；省略则读取已保存报表"),
      }).strict()
  }),
  diagnose_account_health: <R extends z.ZodType,D extends z.ZodType>(reportDaySchema:R,healthDemandSchema:D) => ({
    description:
        "账号体检综合诊断：联合库存、培养画像与三日报表，输出概述结论、钱书缺口补平或扩大的预测、赤金盈余与耗尽预测，并按决策树推荐基建布局、产线配比与换班方式（例如严重缺龙门币且持有鸿雪杜林组时推荐 342 纯钱表；搓玉、保持布局、上线节奏等偏好会改变推荐）。demand 为基建使用偏好，只存在用户浏览器本地、服务端读不到，请从对话询问用户后传入，未提供的项按未设置处理并给默认推荐；reportDays 可在用户口述报表数字时覆盖已保存报表。数据缺口会在 notes 中明确列出，不编造数值。只查绑定状态、干员持有或当前布局用 diagnose_account。",
    inputSchema: z.object({
        demand: healthDemandSchema.describe("基建使用偏好（搓玉计划、产出取向、资源侧重、布局调整、两发电、上线节奏），仅传用户明确回答的项"),
        reportDays: z.array(reportDaySchema).length(3).optional().describe("用户口述的三日报表数值（最旧在前），提供时覆盖已保存报表"),
      }).strict()
  }),
  read_schedule: (AGENT_PLAN_ID:RegExp) => ({
    description: "读取当前对话已验证的服务端排班，并计算24小时赤金产出与贸易消耗后的净收支。追问‘按我的排班剩多少赤金’时使用。本工具不重新求解、不收费；不代表当前仓库库存。",
    inputSchema: z.object({ artifactId: z.string().regex(AGENT_PLAN_ID).optional().describe("通常省略，读取当前对话最后一份排班；只允许本对话已携带的结果引用。") })
  }),
};
