import type { McpToolName } from "@/mcp-policy";

export interface ApiFieldSpec {
  name: string;
  type: string;
  required?: boolean;
  defaultValue?: string;
  descriptionZh: string;
  descriptionEn: string;
}

export interface ApiEndpointDocSpec {
  id: "account" | "tools";
  method: "GET";
  path: string;
  titleZh: string;
  titleEn: string;
  summaryZh: string;
  summaryEn: string;
  purposeZh: string;
  purposeEn: string;
  responseFields: ApiFieldSpec[];
  responseExample: Record<string, unknown>;
}

export interface ApiToolDocSpec {
  summaryZh: string;
  summaryEn: string;
  purposeZh: string;
  purposeEn: string;
  paramsZh: string;
  paramsEn: string;
  fields: ApiFieldSpec[];
  responseFields: ApiFieldSpec[];
  requestBody: Record<string, unknown>;
  responseExample: Record<string, unknown>;
  error400Example: Record<string, unknown>;
}

export const API_ENDPOINT_DOCS: Record<"account" | "tools", ApiEndpointDocSpec> = {
  account: {
    id: "account",
    method: "GET",
    path: "/api/v1/account",
    titleZh: "查询账户与余额",
    titleEn: "Get Account & Balance",
    summaryZh: "查询当前密钥信息、积分钱包余额、云端 MAA 状态与单账号限流配额",
    summaryEn: "Inspect API key info, points wallet balance, cloud MAA status, and per-API limits",
    purposeZh: "在批量调用或发起付费求解前，免费核验当前 API Key 是否有效、查看可用积分（月卡优先、永久兜底）、确认云端工作区是否已上传 MAA 干员池，以及拉取当前账号在各接口上的并发与频控配额。",
    purposeEn: "Free pre-flight check to verify key validity, inspect available points (monthly + permanent), check whether cloud MAA operbox is available, and read per-API concurrency and rate limits.",
    responseFields: [
      { name: "data.key", type: "object", descriptionZh: "当前调用所用的 API Key 元数据（id、name、keyPrefix、scopes、expiresAt）", descriptionEn: "Metadata of the active API key (id, name, keyPrefix, scopes, expiresAt)" },
      { name: "data.wallet", type: "object", descriptionZh: "站内通用积分钱包（totalPoints 可用总额、paidPoints 永久积分、monthlyPoints 有效月卡积分、reservedPoints 预留中）", descriptionEn: "Site points wallet (totalPoints, paidPoints, monthlyPoints, reservedPoints)" },
      { name: "data.rateLimitTier", type: "\"paid\" | \"free_trial\"", descriptionZh: "限流档位：有余额为 paid；零余额时额外受免费体验频控约束", descriptionEn: "Rate limit tier: paid when balance > 0, otherwise free_trial" },
      { name: "data.endpoints / data.tools", type: "object", descriptionZh: "逐接口的启停状态、实时单次收费与单账号并发/频控配额", descriptionEn: "Per-endpoint and per-tool enablement, live point fee, and per-account concurrency/rate limits" },
      { name: "data.capabilities.cloudMaaBox", type: "boolean", descriptionZh: "账号云端工作区是否存在可用的 MAA 干员池文件", descriptionEn: "Whether a cloud MAA operator roster is available for this account" },
    ],
    responseExample: {
      success: true,
      data: {
        key: {
          id: "67902a40-ab70-407d-abaa-947f7e064e80",
          name: "Claude Desktop",
          keyPrefix: "riic_api_0227ca5d",
          scopes: ["tools:invoke"],
          expiresAt: null,
        },
        wallet: {
          paidPoints: 50,
          monthlyPoints: 10,
          monthlyExpiresAt: "2027-01-31T08:00:00.000Z",
          totalPoints: 60,
          reservedPoints: 0,
        },
        rateLimitTier: "paid",
        endpoints: {
          account: { enabled: true, maxConcurrentPerUser: 10, rateLimitCount: 60, rateLimitWindowSeconds: 60 },
          tools: { enabled: true, maxConcurrentPerUser: 10, rateLimitCount: 60, rateLimitWindowSeconds: 60 },
        },
        tools: {
          query_skills: { enabled: true, points: 0, maxConcurrentPerUser: 10, rateLimitCount: 120, rateLimitWindowSeconds: 60 },
          solve_schedule: { enabled: true, points: 1, maxConcurrentPerUser: 1, rateLimitCount: 10, rateLimitWindowSeconds: 600 },
        },
        capabilities: {
          sklandLiveSync: false,
          cloudMaaBox: true,
        },
      },
      requestId: "8c2f3f0c-9a8d-4a51-9a14-31a8d5f21d10",
    },
  },
  tools: {
    id: "tools",
    method: "GET",
    path: "/api/v1/tools",
    titleZh: "获取工具清单",
    titleEn: "List Available Tools",
    summaryZh: "动态获取当前已启用的全部工具、实时定价、限流参数与 JSON Schema",
    summaryEn: "Dynamically fetch enabled tools, live point pricing, limits, and JSON Schemas",
    purposeZh: "供脚本、第三方应用与 RIIC-MCP 适配器自动发现当前站点已启用的全部开放工具，包含最新固定积分单价、单账号并发与频控阈值，以及标准 draft-7 JSON Schema 参数定义（被管理员暂停的工具不会出现在列表中）。",
    purposeEn: "Enables SDKs, scripts, and RIIC-MCP to dynamically discover enabled tools, live fixed-point fees, per-account limits, and draft-7 JSON Schemas.",
    responseFields: [
      { name: "data.version", type: "string", descriptionZh: "开放 API 协议版本号（当前固定为 \"v1\"）", descriptionEn: "Open API version (currently \"v1\")" },
      { name: "data.pointValueRmb", type: "number", descriptionZh: "积分参考面值（单位：元/积分，当前为 0.1）", descriptionEn: "Reference RMB value per point (0.1)" },
      { name: "data.tools[]", type: "array", descriptionZh: "已启用的工具描述数组，每项包含 name、title、description、category、inputSchema、pricing、limits 与 annotations", descriptionEn: "Enabled tool descriptors containing name, title, description, category, inputSchema, pricing, limits, and annotations" },
    ],
    responseExample: {
      success: true,
      data: {
        version: "v1",
        pointValueRmb: 0.1,
        tools: [
          {
            name: "query_skills",
            title: "基建技能查询",
            titleEn: "Query RIIC Skills",
            description: "按干员名/ID、技能名、效果关键词或标签查询《明日方舟》基建技能原文、标签与解锁练度。",
            category: "readonly",
            inputSchema: {
              type: "object",
              properties: {
                query: { type: "string", minLength: 1, maxLength: 120 },
                tag: { type: "string" },
                limit: { type: "integer", minimum: 1, maximum: 30 },
              },
              required: ["query"],
              additionalProperties: false,
            },
            pricing: { points: 0, currency: "points" },
            limits: { maxConcurrentPerUser: 10, rateLimitCount: 120, rateLimitWindowSeconds: 60 },
            annotations: { readOnlyHint: true, idempotentHint: true, supportsCustomOperbox: false },
          },
        ],
      },
      requestId: "2b4d9a61-4d89-4e67-9f25-7a0415c9a422",
    },
  },
};

export const API_ENDPOINT_RESPONSES = {
  account: API_ENDPOINT_DOCS.account.responseExample,
  tools: API_ENDPOINT_DOCS.tools.responseExample,
} as const;

export const API_TOOL_DOCS: Record<McpToolName, ApiToolDocSpec> = {
  resolve_operator: {
    summaryZh: "干员名 / 外号 / 简称消歧，查询规范身份与专精资格",
    summaryEn: "Resolve operator aliases/IDs to canonical identity and mastery eligibility",
    purposeZh: "将玩家口语简称、外号、英文名、拼音或干员 ID（如「银老板」「char_172_svrash」）解析为标准干员身份，并核对当前干员池中的持有状态、精英化阶段与专精资格；适合在调用专精计算或核对干员前先做实体消歧。",
    purposeEn: "Resolves Chinese nicknames, English names, pinyin, or operator IDs into canonical operator identity along with ownership, elite phase, and mastery eligibility from cloud MAA, custom operbox, or sample roster.",
    paramsZh: "query (string 必填, 干员名/简称/ID)；operbox? (可选自定义干员池)",
    paramsEn: "query (string, required); operbox? (optional custom roster array)",
    fields: [
      { name: "arguments.query", type: "string", required: true, descriptionZh: "干员名称、外号、英文名、拼音或干员 ID（1–80 字符）", descriptionEn: "Operator name, nickname, English name, pinyin, or ID (1–80 chars)" },
      { name: "arguments.operbox", type: "OperBoxEntry[]", descriptionZh: "可选：自定义干员池数组（1–1000 条，兼容 MAA 导出格式）；省略时按云端 MAA → 示例池兜底", descriptionEn: "Optional custom roster (1–1000 entries, MAA format); falls back to cloud MAA then sample roster" },
    ],
    responseFields: [
      { name: "result.operator", type: "object", descriptionZh: "解析出的标准干员信息（id、name、rarity、profession）", descriptionEn: "Resolved canonical operator metadata (id, name, rarity, profession)" },
      { name: "result.ownershipKnown / own / elite", type: "boolean / number", descriptionZh: "在当前干员池中是否可判定持有、是否拥有及精英化阶段", descriptionEn: "Whether ownership is known, owned flag, and elite phase" },
      { name: "result.warnings", type: "string[]", descriptionZh: "若干员未持有、未精二或仅命中模糊候选时返回的提示信息", descriptionEn: "Warnings when operator is unowned, below Elite 2, or ambiguously matched" },
    ],
    requestBody: {
      arguments: {
        query: "银灰",
      },
    },
    responseExample: {
      success: true,
      data: {
        tool: "resolve_operator",
        result: {
          operator: { id: "char_172_svrash", name: "银灰", rarity: 6, profession: "GUARD" },
          ownershipKnown: true,
          own: true,
          elite: 2,
          warnings: [],
        },
        billing: { chargedPoints: 0, usageId: null, remainingPoints: 60 },
      },
      requestId: "a1c02e4b-1b7d-4e92-8b3d-901f2d5e8801",
    },
    error400Example: {
      success: false,
      error: {
        code: "AIC-REQ-1001",
        message: "工具参数校验失败，请检查入参格式。",
        retryable: false,
        fieldErrors: [{ path: "query", code: "too_small", message: "Too small: expected string to have >=1 characters" }],
      },
      requestId: "a1c02e4b-1b7d-4e92-8b3d-901f2d5e8801",
    },
  },
  query_skills: {
    summaryZh: "按干员、技能名、关键词或标签查询基建技能原文与解锁练度",
    summaryEn: "Search RIIC base skills by operator, skill name, keyword, or tag",
    purposeZh: "检索《明日方舟》基建技能数据库，返回匹配的干员名、技能名称、所属设施、解锁精英阶段、效果标签与完整技能描述。适用于技能百科问答、筛选特定设施（贸易站/制造站/中枢等）加成干员。",
    purposeEn: "Queries the Arknights RIIC skill database by operator name/ID, skill text, or tag filter. Returns skill names, unlock phase, facility tags, and verbatim descriptions.",
    paramsZh: "query (string 必填, 干员/技能/关键词)；tag? (标签过滤)；limit? (1–30, 默认 12)",
    paramsEn: "query (string, required); tag? (optional tag filter); limit? (1–30, default 12)",
    fields: [
      { name: "arguments.query", type: "string", required: true, descriptionZh: "干员名/ID、技能名或效果关键词（1–120 字符），如「银灰」「订单效率」「赤金」", descriptionEn: "Operator name/ID, skill name, or effect keyword (1–120 chars)" },
      { name: "arguments.tag", type: "string", descriptionZh: "可选标签过滤（1–60 字符），如「生产力」「订单效率」「心情消耗」", descriptionEn: "Optional tag filter (1–60 chars)" },
      { name: "arguments.limit", type: "integer", defaultValue: "12", descriptionZh: "返回条数上限（1–30）", descriptionEn: "Maximum number of results (1–30)" },
    ],
    responseFields: [
      { name: "result.total", type: "number", descriptionZh: "匹配到的技能总条数", descriptionEn: "Total matched skills count" },
      { name: "result.items[]", type: "array", descriptionZh: "技能列表，包含 operatorId、operatorName、skillName、unlock、tags、description", descriptionEn: "Matched skill items with operator info, unlock phase, tags, and description" },
    ],
    requestBody: {
      arguments: {
        query: "银灰",
        limit: 3,
      },
    },
    responseExample: {
      success: true,
      data: {
        tool: "query_skills",
        result: {
          query: "银灰",
          total: 2,
          items: [
            {
              operatorId: "char_172_svrash",
              operatorName: "银灰",
              skillName: "喀兰之主",
              unlock: "精二",
              tags: ["贸易站", "订单效率"],
              description: "进驻贸易站时，订单获取效率+20%，且订单上限+4",
            },
          ],
        },
        billing: { chargedPoints: 0, usageId: null, remainingPoints: 60 },
      },
      requestId: "b2d13f5c-2c8e-4f03-9c4e-012a3e6f9902",
    },
    error400Example: {
      success: false,
      error: {
        code: "AIC-REQ-1001",
        message: "工具参数校验失败，请检查入参格式。",
        retryable: false,
        fieldErrors: [{ path: "limit", code: "too_big", message: "Too big: expected number to be <=30" }],
      },
      requestId: "b2d13f5c-2c8e-4f03-9c4e-012a3e6f9902",
    },
  },
  kb_route: {
    summaryZh: "公开基建知识库导诊，定位最相关文档路径与别名条目",
    summaryEn: "Route a question to the most relevant RIIC knowledge base documents",
    purposeZh: "针对基建机制问题（如搓玉、源石碎片、无人机折算、体系搭配）先做知识库索引检索，返回最相关的 Markdown 文档相对路径列表与相关性提示，供下一步调用 kb_read 读取正文。",
    purposeEn: "Searches the public RIIC knowledge base index for topics such as Orundum farming or drone formulas, returning ranked relative document paths for kb_read.",
    paramsZh: "question (string 必填, 1–300 字, 知识库主题或关键词)",
    paramsEn: "question (string, required, 1–300 chars)",
    fields: [
      { name: "arguments.question", type: "string", required: true, descriptionZh: "要检索的问题或主题关键词（1–300 字符），如「搓玉 源石碎片 243」", descriptionEn: "Topic or question keywords (1–300 chars)" },
    ],
    responseFields: [
      { name: "result.documents[]", type: "array", descriptionZh: "按相关性排序的文档候选列表，含 path（供 kb_read 读取）、title 与匹配分值", descriptionEn: "Ranked knowledge base document candidates with relative path for kb_read" },
    ],
    requestBody: {
      arguments: {
        question: "搓玉 源石碎片 243 布局",
      },
    },
    responseExample: {
      success: true,
      data: {
        tool: "kb_route",
        result: {
          question: "搓玉 源石碎片 243 布局",
          documents: [
            {
              path: "docs/1-基础设定/资源体系/产出常数表.md",
              title: "产出常数表",
              score: 0.92,
            },
          ],
        },
        billing: { chargedPoints: 0, usageId: null, remainingPoints: 60 },
      },
      requestId: "c3e2406d-3d9f-4014-ad5f-123b4f70aa03",
    },
    error400Example: {
      success: false,
      error: {
        code: "AIC-REQ-1001",
        message: "工具参数校验失败，请检查入参格式。",
        retryable: false,
        fieldErrors: [{ path: "question", code: "too_small", message: "Too small: expected string to have >=1 characters" }],
      },
      requestId: "c3e2406d-3d9f-4014-ad5f-123b4f70aa03",
    },
  },
  kb_read: {
    summaryZh: "分页读取公开基建知识库 Markdown 文档正文",
    summaryEn: "Read paginated Markdown content from the public RIIC knowledge base",
    purposeZh: "按 kb_route 返回的相对路径读取知识库文档原文。单次最多返回约 16K 字符，若文档较长会返回 hasMore 与 nextOffset，可传入 offset 连续翻页读取。",
    purposeEn: "Reads a knowledge base Markdown file identified by kb_route in paginated 16K-character slices using offset / nextOffset.",
    paramsZh: "path (string 必填, 来自 kb_route)；offset? (分页偏移量, 默认 0)",
    paramsEn: "path (string, required from kb_route); offset? (pagination offset, default 0)",
    fields: [
      { name: "arguments.path", type: "string", required: true, descriptionZh: "知识库内相对路径（必须来自 kb_route，1–300 字符）", descriptionEn: "Relative document path returned by kb_route (1–300 chars)" },
      { name: "arguments.offset", type: "integer", defaultValue: "0", descriptionZh: "分页续读偏移量（0–2,000,000），传入上次返回的 nextOffset", descriptionEn: "Pagination character offset (0–2,000,000)" },
    ],
    responseFields: [
      { name: "result.content", type: "string", descriptionZh: "当前页 Markdown 正文片段", descriptionEn: "Markdown slice for the requested offset" },
      { name: "result.hasMore / nextOffset", type: "boolean / number | null", descriptionZh: "是否还有后续内容及下一页偏移量", descriptionEn: "Pagination continuation flag and next offset" },
    ],
    requestBody: {
      arguments: {
        path: "docs/1-基础设定/资源体系/产出常数表.md",
        offset: 0,
      },
    },
    responseExample: {
      success: true,
      data: {
        tool: "kb_read",
        result: {
          path: "docs/1-基础设定/资源体系/产出常数表.md",
          offset: 0,
          hasMore: false,
          nextOffset: null,
          content: "# 产出常数表\n\n- 制造站赤金单日基础产出...",
        },
        billing: { chargedPoints: 0, usageId: null, remainingPoints: 60 },
      },
      requestId: "d4f3517e-4ea0-4125-be60-234c5081bb04",
    },
    error400Example: {
      success: false,
      error: {
        code: "AIC-REQ-1001",
        message: "工具参数校验失败，请检查入参格式。",
        retryable: false,
        fieldErrors: [{ path: "path", code: "too_small", message: "Too small: expected string to have >=1 characters" }],
      },
      requestId: "d4f3517e-4ea0-4125-be60-234c5081bb04",
    },
  },
  load_agent_skill: {
    summaryZh: "按 ID 加载已启用的站内基建分析任务指引",
    summaryEn: "Load an enabled RIIC analysis workflow guide by ID",
    purposeZh: "读取站内管理员已启用的白名单任务指引（SOP / 分析规范文档），帮助外部 Agent 按照统一口径进行排班诊断、产出分析或专精规划。",
    purposeEn: "Loads an enabled site analysis guide (whitelisted workflow SOP) by ID so external agents follow consistent analytical standards.",
    paramsZh: "id (string 必填, 已启用的站内任务指引 ID)",
    paramsEn: "id (string, required, enabled guide ID)",
    fields: [
      { name: "arguments.id", type: "string", required: true, descriptionZh: "已启用的任务指引 ID（1–80 字符）", descriptionEn: "Enabled workflow guide ID (1–80 chars)" },
    ],
    responseFields: [
      { name: "result.id / title / content", type: "string", descriptionZh: "指引标识、标题与完整 Markdown 正文", descriptionEn: "Guide ID, title, and Markdown instructions" },
    ],
    requestBody: {
      arguments: {
        id: "infra-scheduling-guide",
      },
    },
    responseExample: {
      success: true,
      data: {
        tool: "load_agent_skill",
        result: {
          id: "infra-scheduling-guide",
          title: "基建排班分析指引",
          content: "## 执行步骤\n1. 先通过 preview_solve_defaults 确认默认布局与干员来源...",
        },
        billing: { chargedPoints: 0, usageId: null, remainingPoints: 60 },
      },
      requestId: "e504628f-5fb1-4236-cf71-345d6192cc05",
    },
    error400Example: {
      success: false,
      error: {
        code: "AIC-REQ-1001",
        message: "工具参数校验失败，请检查入参格式。",
        retryable: false,
        fieldErrors: [{ path: "id", code: "too_small", message: "Too small: expected string to have >=1 characters" }],
      },
      requestId: "e504628f-5fb1-4236-cf71-345d6192cc05",
    },
  },
  preview_solve_defaults: {
    summaryZh: "只读预览排班默认配置（布局、干员源、换班节奏与场景配方）",
    summaryEn: "Preview default schedule solver parameters without consuming compute",
    purposeZh: "在发起付费的 solve_schedule 前，免费预览当前账号将采用的默认基建布局（最近保存排班或 243）、干员来源（云端 MAA 或示例池）、换班节奏以及指定场景（常规/搓玉/产钱）下的制造站与贸易站配方。",
    purposeEn: "Read-only preview of the layout preset, operator pool source, shift rotation, and factory/trade recipes that solve_schedule will apply for a given scenario.",
    paramsZh: "scene? (\"balanced\" | \"orundum\" | \"money\", 默认 balanced)",
    paramsEn: "scene? (\"balanced\" | \"orundum\" | \"money\", default balanced)",
    fields: [
      { name: "arguments.scene", type: "\"balanced\" | \"orundum\" | \"money\"", defaultValue: "\"balanced\"", descriptionZh: "目标场景：balanced=常规、orundum=搓玉、money=纯产钱", descriptionEn: "Target scenario: balanced, orundum, or money" },
    ],
    responseFields: [
      { name: "result.layoutPreset / layoutSource", type: "string", descriptionZh: "将采用的基建布局预设及来源（最近保存排班或默认 243）", descriptionEn: "Resolved base layout preset and source" },
      { name: "result.boxSource / rotation", type: "string", descriptionZh: "默认干员池来源（maa 或 sample）与换班节奏（如 abc_12_12_12）", descriptionEn: "Default operator box source and shift rotation" },
      { name: "result.factoryRecipes / tradeOrders", type: "string[]", descriptionZh: "按场景自动套用的制造站与贸易站默认配方列表", descriptionEn: "Resolved factory recipes and trade post orders" },
    ],
    requestBody: {
      arguments: {
        scene: "balanced",
      },
    },
    responseExample: {
      success: true,
      data: {
        tool: "preview_solve_defaults",
        result: {
          layoutPreset: "243",
          layoutSource: "未找到历史排班，使用默认值 243",
          boxSource: "maa",
          rotation: "abc_12_12_12",
          fiammettaEnable: false,
          scenario: "balanced",
          factoryRecipes: ["gold", "gold", "battle_record", "battle_record"],
          tradeOrders: ["gold", "gold"],
          scenarioNote: "沿用布局默认配方。",
        },
        billing: { chargedPoints: 0, usageId: null, remainingPoints: 60 },
      },
      requestId: "f6157390-60c2-4347-d082-456e72a3dd06",
    },
    error400Example: {
      success: false,
      error: {
        code: "AIC-REQ-1001",
        message: "工具参数校验失败，请检查入参格式。",
        retryable: false,
        fieldErrors: [{ path: "scene", code: "invalid_value", message: "Invalid option: expected balanced | orundum | money" }],
      },
      requestId: "f6157390-60c2-4347-d082-456e72a3dd06",
    },
  },
  diagnose_account: {
    summaryZh: "查看账号云端 MAA 干员池概况、指定干员练度与最近保存排班",
    summaryEn: "Inspect cloud MAA operator pool stats, specific operators, and saved plans",
    purposeZh: "检查当前 API Key 所属账号在云端工作区中保存的 MAA 干员池统计（总拥有数、精二数、分星级统计）、最近保存的排班记录，并可传入最多 30 名干员名/ID 批量核对持有与练度。",
    purposeEn: "Returns cloud MAA roster statistics (owned count, Elite 2 count, rarity distribution), recent saved schedules, and optional per-operator status checks (up to 30 names/IDs).",
    paramsZh: "operators? (string[], 最多 30 个待核对的干员规范名或 ID)",
    paramsEn: "operators? (string[], up to 30 canonical operator names or IDs)",
    fields: [
      { name: "arguments.operators", type: "string[]", descriptionZh: "可选：需要核对持有状态与练度的干员规范名或 ID 数组（最多 30 个）", descriptionEn: "Optional array of up to 30 operator names or IDs to inspect" },
    ],
    responseFields: [
      { name: "result.operators[]", type: "array", descriptionZh: "指定干员的持有状态、精英化阶段与等级", descriptionEn: "Ownership, elite phase, and level for requested operators" },
      { name: "result.operatorPool", type: "object", descriptionZh: "干员池来源（maa/sample）、总持有数、精二数与各星级统计", descriptionEn: "Roster source and summary counts by rarity/elite" },
      { name: "result.savedPlans[]", type: "array", descriptionZh: "账号云端最近保存的最多 3 套排班摘要", descriptionEn: "Up to 3 most recently saved plans" },
    ],
    requestBody: {
      arguments: {
        operators: ["银灰", "巫恋", "龙舌兰"],
      },
    },
    responseExample: {
      success: true,
      data: {
        tool: "diagnose_account",
        result: {
          operators: [
            { query: "银灰", id: "char_172_svrash", name: "银灰", own: true, elite: 2, level: 90 },
          ],
          operatorPool: {
            source: "maa",
            sourceName: "MAA 上传干员池（云端工作区）",
            isSample: false,
            owned: 286,
            elite2: 142,
            byRarity: { star6: 78, star5: 120, star4: 62 },
          },
          skland: { connected: false, reason: "外部 API 通道暂不读取浏览器森空岛会话..." },
          savedPlans: [{ title: "243 常规三班", createdAt: "2027-01-01T06:00:00.000Z", layoutLabel: "243" }],
        },
        billing: { chargedPoints: 0, usageId: null, remainingPoints: 60 },
      },
      requestId: "072684a1-71d3-4458-e193-567f83b4ee07",
    },
    error400Example: {
      success: false,
      error: {
        code: "AIC-REQ-1001",
        message: "工具参数校验失败，请检查入参格式。",
        retryable: false,
        fieldErrors: [{ path: "operators", code: "too_big", message: "Too big: expected array to have <=30 items" }],
      },
      requestId: "072684a1-71d3-4458-e193-567f83b4ee07",
    },
  },
  calculate_recruitment: {
    summaryZh: "公招词条组合计算，输出保底星级与候选干员（支持个人未拥有筛选）",
    summaryEn: "Compute public recruitment tag combinations, minimum rarities, and candidates",
    purposeZh: "传入公开招募界面出现的 1–5 个中文词条，枚举全部有效词条组合，给出每种组合的最低保底星级与候选干员清单；结合云端 MAA 或自定义 operbox 时还可筛选未拥有干员。",
    purposeEn: "Enumerates all valid combinations from 1–5 Arknights recruitment tags, calculating guaranteed minimum rarity, candidate operators, and optional unowned-only filtering.",
    paramsZh: "tags (string[] 必填, 1–5 个中文词条)；minutes? (60–540 步长 10)；fourStarOnly?；missingOnly?；operbox?",
    paramsEn: "tags (string[], 1–5 Chinese tags); minutes? (60–540 step 10); fourStarOnly?; missingOnly?; operbox?",
    fields: [
      { name: "arguments.tags", type: "string[]", required: true, descriptionZh: "公招界面出现的 1–5 个官方中文词条（如「资深干员」「狙击干员」「爆发」）", descriptionEn: "1–5 official Chinese recruitment tag names" },
      { name: "arguments.minutes", type: "integer", defaultValue: "540", descriptionZh: "招聘时间（分钟，60–540 且必须为 10 的倍数，9 小时为 540）", descriptionEn: "Recruitment duration in minutes (60–540, step 10)" },
      { name: "arguments.fourStarOnly", type: "boolean", defaultValue: "false", descriptionZh: "是否仅保留保底 4 星及以上的词条组合", descriptionEn: "Return only combinations guaranteeing >= 4 stars" },
      { name: "arguments.missingOnly", type: "boolean", defaultValue: "false", descriptionZh: "是否仅保留包含未拥有干员的组合（需云端 MAA 或传入 operbox）", descriptionEn: "Return only combinations containing unowned operators" },
      { name: "arguments.operbox", type: "OperBoxEntry[]", descriptionZh: "可选：自定义干员池（1–1000 条）用于判定个人持有状态", descriptionEn: "Optional custom roster (1–1000 entries) for ownership checks" },
    ],
    responseFields: [
      { name: "result.results[]", type: "array", descriptionZh: "全部有效词条组合数组，含 tags、minimumRarity、missingCount 与 operators 候选干员列表", descriptionEn: "Valid tag combinations with minimumRarity, missingCount, and candidate operators" },
      { name: "data.billing", type: "object", descriptionZh: "本次扣费明细（chargedPoints、usageId、remainingPoints）", descriptionEn: "Billing summary (chargedPoints, usageId, remainingPoints)" },
    ],
    requestBody: {
      arguments: {
        tags: ["资深干员", "狙击干员", "群攻", "治疗", "防护"],
        minutes: 540,
        fourStarOnly: true,
      },
    },
    responseExample: {
      success: true,
      data: {
        tool: "calculate_recruitment",
        result: {
          source: "maa",
          minutes: 540,
          ownershipKnown: true,
          results: [
            {
              tags: ["资深干员", "狙击干员"],
              minimumRarity: 5,
              missingCount: 0,
              operators: [
                { id: "char_129_bluep", name: "蓝毒", rarity: 5, ownership: "owned" },
                { id: "char_145_prove", name: "普罗旺斯", rarity: 5, ownership: "owned" },
              ],
            },
          ],
        },
        billing: { chargedPoints: 0.1, usageId: "9f10b21a-3d64-4b88-9b7a-112233445566", remainingPoints: 59.9 },
      },
      requestId: "183795b2-82e4-4569-f2a4-678094c5ff08",
    },
    error400Example: {
      success: false,
      error: {
        code: "AIC-REQ-1001",
        message: "工具参数校验失败，请检查入参格式。",
        retryable: false,
        fieldErrors: [{ path: "tags", code: "too_small", message: "Too small: expected array to have >=1 items" }],
      },
      requestId: "183795b2-82e4-4569-f2a4-678094c5ff08",
    },
  },
  calculate_mastery: {
    summaryZh: "单技能专精训练计算，生成「省操作」与「极速」两套教官换人方案",
    summaryEn: "Calculate single-skill mastery plans with both low-effort and fastest timelines",
    purposeZh: "基于云端 MAA、自定义 operbox 或示例池，为指定干员的专精阶段（如 0→3）计算最优训练室教官搭配，对比「省操作」与「极速」两套方案的总耗时、节省时间与逐步换人时间线。",
    purposeEn: "Computes optimal training room instructor schedules (simple vs. fast plans) for a target operator's mastery progression, including total duration, saved time, and step-by-step swap instructions.",
    paramsZh: "targetOperator (string 必填)；current? (0|1|2)；target (1|2|3 必填且 > current)；controlBonus?；bufferMinutes?；environment?；operbox?",
    paramsEn: "targetOperator (string); current? (0|1|2); target (1|2|3 > current); controlBonus?; bufferMinutes?; environment?; operbox?",
    fields: [
      { name: "arguments.targetOperator", type: "string", required: true, descriptionZh: "目标干员名称、简称或 ID（1–80 字符）", descriptionEn: "Target operator name, alias, or ID (1–80 chars)" },
      { name: "arguments.current", type: "0 | 1 | 2", defaultValue: "0", descriptionZh: "当前专精等级", descriptionEn: "Current mastery level (0, 1, or 2)" },
      { name: "arguments.target", type: "1 | 2 | 3", required: true, descriptionZh: "目标专精等级（必须严格大于 current）", descriptionEn: "Target mastery level (1, 2, or 3; must be > current)" },
      { name: "arguments.controlBonus", type: "boolean", defaultValue: "true", descriptionZh: "是否计入控制中枢 +5% 训练提速加成", descriptionEn: "Include Control Center +5% training speed bonus" },
      { name: "arguments.bufferMinutes", type: "number", defaultValue: "1", descriptionZh: "减半教官换人预留缓冲时间（分钟，0–1440）", descriptionEn: "Instructor swap buffer in minutes (0–1440)" },
      { name: "arguments.environment", type: "object", descriptionZh: "可选环境加成参数对象（如阵营/设施人数），省略按 0 计算", descriptionEn: "Optional environment bonus counts" },
      { name: "arguments.operbox", type: "OperBoxEntry[]", descriptionZh: "可选：自定义干员池（1–1000 条）", descriptionEn: "Optional custom roster (1–1000 entries)" },
    ],
    responseFields: [
      { name: "result.simple / result.fast", type: "object", descriptionZh: "省操作与极速两套方案的总耗时（totalSeconds / totalTime）与换人指引 instructions[]", descriptionEn: "Simple and fast plans with durations and step-by-step swap instructions" },
      { name: "result.savedSeconds", type: "number", descriptionZh: "极速方案相比省操作方案节省的秒数", descriptionEn: "Seconds saved by choosing the fast plan over the simple plan" },
    ],
    requestBody: {
      arguments: {
        targetOperator: "银灰",
        current: 0,
        target: 3,
        controlBonus: true,
      },
    },
    responseExample: {
      success: true,
      data: {
        tool: "calculate_mastery",
        result: {
          source: "maa",
          targetOperator: { id: "char_172_svrash", name: "银灰" },
          settings: { current: 0, target: 3, controlBonus: true, bufferMinutes: 1 },
          simple: { totalSeconds: 112320, totalTime: "31小时12分", instructions: ["专一：艾丽妮全程..."] },
          fast: { totalSeconds: 97200, totalTime: "27小时00分", instructions: ["专一：艾丽妮前 4 小时后换..."] },
          savedSeconds: 15120,
        },
        billing: { chargedPoints: 0.1, usageId: "2a21c32b-4e75-4c99-ac8b-223344556677", remainingPoints: 59.8 },
      },
      requestId: "2948a6c3-93f5-467a-03b5-7891a5d60009",
    },
    error400Example: {
      success: false,
      error: {
        code: "AIC-REQ-1001",
        message: "工具参数校验失败，请检查入参格式。",
        retryable: false,
        fieldErrors: [{ path: "target", code: "custom", message: "目标专精等级必须高于当前专精等级。" }],
      },
      requestId: "2948a6c3-93f5-467a-03b5-7891a5d60009",
    },
  },
  analyze_daily_production: {
    summaryZh: "基建三日报表日产出分析，评估产能档位、钱书比与赤金每日盈亏",
    summaryEn: "Analyze 3-day base production reports for output tier, LMD/EXP ratio, and gold balance",
    purposeZh: "根据传入的连续三天基建报表数值（最旧在前；省略则尝试读取本地已保存报表），评估账号整体基建日产出档位、龙门币/作战记录产出比以及赤金每日净盈亏情况。",
    purposeEn: "Evaluates 3 consecutive days of base production metrics (oldest first, or saved local report), outputting production tier, LMD-to-EXP ratio, and daily gold surplus/deficit.",
    paramsZh: "reportDays? (长度必须为 3 的数组, 最旧在前; 每天含 lmd / goldValue / experience / orundum?)",
    paramsEn: "reportDays? (array of 3 days, oldest first: { lmd?, goldValue?, experience?, orundum? })",
    fields: [
      { name: "arguments.reportDays", type: "ReportDay[3]", descriptionZh: "可选：长度必须为 3 的数组（最旧一天在前），每天可含 lmd（龙门币）、goldValue（赤金价值）、experience（作战记录）、orundum（合成玉）；省略则读取账号本地已保存报表", descriptionEn: "Optional 3-day array (oldest first) with lmd, goldValue, experience, orundum; falls back to saved local report" },
    ],
    responseFields: [
      { name: "result.dailyAverage", type: "object", descriptionZh: "三日日均龙门币、赤金价值、作战记录与等效总产出", descriptionEn: "3-day average LMD, gold value, EXP, and total equivalent output" },
      { name: "result.goldBalancePerDay", type: "number", descriptionZh: "赤金日均净盈亏（负值表示赤金入不敷出，需调整贸易/制造比）", descriptionEn: "Daily net gold balance (negative indicates gold deficit)" },
    ],
    requestBody: {
      arguments: {
        reportDays: [
          { lmd: 42000, goldValue: 38000, experience: 36000, orundum: 0 },
          { lmd: 45000, goldValue: 40000, experience: 35000, orundum: 0 },
          { lmd: 43500, goldValue: 39000, experience: 37000, orundum: 0 },
        ],
      },
    },
    responseExample: {
      success: true,
      data: {
        tool: "analyze_daily_production",
        result: {
          available: true,
          source: "conversation",
          dailyAverage: { lmd: 43500, goldValue: 39000, experience: 36000, totalEquivalent: 79500 },
          goldBalancePerDay: -4500,
          summary: "近三日日均龙门币 43,500、作战记录 36,000，赤金日均净缺口 4,500。",
        },
        billing: { chargedPoints: 0.1, usageId: "3b32d43c-5f86-4daa-bd9c-334455667788", remainingPoints: 59.7 },
      },
      requestId: "3a59b7d4-a406-478b-14c6-8902b6e71110",
    },
    error400Example: {
      success: false,
      error: {
        code: "AIC-REQ-1001",
        message: "工具参数校验失败，请检查入参格式。",
        retryable: false,
        fieldErrors: [{ path: "reportDays", code: "too_small", message: "Too small: expected array to have >=3 items" }],
      },
      requestId: "3a59b7d4-a406-478b-14c6-8902b6e71110",
    },
  },
  solve_schedule: {
    summaryZh: "调用站内排班求解器，计算基建三班轮换方案、预估产出与 MAA JSON",
    summaryEn: "Run the RIIC infrastructure solver for full shift plans, daily output, and optional MAA JSON",
    purposeZh: "核心计算接口：调用站内 Rust 排班求解器，结合指定布局预设（243/153/333/252/342）、干员来源（云端 MAA / 自定义 operbox / 全精二示例）、场景配方与换班节奏，生成完整基建排班表、日均产出预估与练卡建议；设置 includeMaa=true 时附带经白名单清洗的 MAA 导入 JSON。建议附带 Idempotency-Key，求解超时（>180s）或异常将自动退还 1 积分。",
    purposeEn: "Core solver endpoint: computes optimal multi-shift RIIC schedules, daily output projections, and training recommendations using cloud MAA, custom operbox, or sample roster. Set includeMaa=true for sanitized MAA JSON. Always include Idempotency-Key; failures/timeouts (>180s) auto-refund 1 point.",
    paramsZh: "layoutPreset? (243/153/333/252/342)；boxSource? (maa/sample/custom)；operbox?；scene?；rotation?；manufactureRecipes?；tradeOrders?；fiammettaEnable?；includeMaa?",
    paramsEn: "layoutPreset?; boxSource? (maa/sample/custom); operbox?; scene?; rotation?; manufactureRecipes?; tradeOrders?; fiammettaEnable?; includeMaa?",
    fields: [
      { name: "arguments.layoutPreset", type: "\"243\" | \"153\" | \"333\" | \"252\" | \"342\"", defaultValue: "最近排班 / \"243\"", descriptionZh: "基建布局预设；省略时优先取最近保存排班，否则兜底 243", descriptionEn: "Base layout preset; defaults to last saved plan or 243" },
      { name: "arguments.boxSource", type: "\"maa\" | \"sample\" | \"custom\"", defaultValue: "auto", descriptionZh: "干员来源：maa=云端 MAA、sample=全精二示例、custom=自定义 operbox（传入 operbox 时自动为 custom）", descriptionEn: "Operator roster source: maa, sample, or custom" },
      { name: "arguments.operbox", type: "OperBoxEntry[]", descriptionZh: "可选：自定义干员池（1–1000 条，请求体上限 512 KB）", descriptionEn: "Optional custom operator roster (1–1000 entries, 512 KB max body)" },
      { name: "arguments.scene", type: "\"balanced\" | \"orundum\" | \"money\"", defaultValue: "\"balanced\"", descriptionZh: "场景预设配方：balanced=常规、orundum=搓玉、money=纯产钱", descriptionEn: "Scenario preset: balanced, orundum, or money" },
      { name: "arguments.rotation", type: "\"abc_12_12_12\" | \"abc_12_6_6\" | \"main_backup_12_12\"", defaultValue: "\"abc_12_12_12\"", descriptionZh: "换班节奏配置", descriptionEn: "Shift rotation profile" },
      { name: "arguments.manufactureRecipes / tradeOrders", type: "string[]", descriptionZh: "可选：按顺序覆盖制造站配方（gold/battle_record/originium）或贸易站订单（gold/originium）", descriptionEn: "Optional per-room recipe or trade order overrides" },
      { name: "arguments.fiammettaEnable", type: "boolean", defaultValue: "false", descriptionZh: "是否启用菲亚梅塔换班", descriptionEn: "Whether to enable Fiammetta shift swaps" },
      { name: "arguments.includeMaa", type: "boolean", defaultValue: "false", descriptionZh: "是否在返回中附带经白名单清洗的可导入 MAA JSON", descriptionEn: "Include sanitized MAA JSON export in result.maa" },
    ],
    responseFields: [
      { name: "result.plan", type: "object", descriptionZh: "求解后的排班方案、日均龙门币/经验预估与练卡建议摘要", descriptionEn: "Projected shift schedule, daily output summary, and training suggestions" },
      { name: "result.maa", type: "object (optional)", descriptionZh: "仅当 includeMaa=true 时返回，经过安全白名单清洗的 MAA 导入 JSON", descriptionEn: "Sanitized MAA schedule JSON returned when includeMaa=true" },
      { name: "data.billing", type: "object", descriptionZh: "计费明细（chargedPoints、usageId、remainingPoints）", descriptionEn: "Billing details (chargedPoints, usageId, remainingPoints)" },
    ],
    requestBody: {
      arguments: {
        layoutPreset: "243",
        boxSource: "sample",
        scene: "balanced",
        rotation: "abc_12_12_12",
        fiammettaEnable: false,
        includeMaa: true,
      },
    },
    responseExample: {
      success: true,
      data: {
        tool: "solve_schedule",
        result: {
          solved: true,
          defaultsApplied: {
            layoutPreset: "243",
            layoutSource: "explicit",
            boxSource: "sample",
            rotation: "abc_12_12_12",
            scenario: "balanced",
            scenarioNote: "沿用布局默认配方。",
          },
          factoryRecipes: ["gold", "gold", "battle_record", "battle_record"],
          tradeOrders: ["gold", "gold"],
          operatorCount: 312,
          plan: {
            summary: { dailyLmd: 54200, dailyExp: 44800, dailyTotalValue: 99000 },
            shifts: ["...三班各设施入驻干员列表..."],
          },
          maa: { title: "243-balanced", plans: ["...白名单清洗后的 MAA 排班 JSON..."] },
        },
        billing: { chargedPoints: 1, usageId: "4c43e54d-6097-4ebb-cead-445566778899", remainingPoints: 58.7 },
      },
      requestId: "4b6ac8e5-b517-489c-25d7-9a13c7f82211",
    },
    error400Example: {
      success: false,
      error: {
        code: "AIC-BOX-1101",
        message: "云端工作区没有可用的 MAA 干员池，请先在网站上传 MAA 文件、传入 operbox 参数或改用 sample 来源。",
        retryable: false,
      },
      requestId: "4b6ac8e5-b517-489c-25d7-9a13c7f82211",
    },
  },
};

export const PAID_ERROR_402_EXAMPLE = {
  success: false,
  error: {
    code: "AIC-BILLING-4101",
    message: "积分不足，本次调用需要更多可用积分，请先前往 /billing 补充积分。",
    retryable: false,
  },
  requestId: "932c1e19-3161-420a-8e6d-5c61e2c5a25c",
} as const;
