import type { GetPromptResult, Prompt } from "@modelcontextprotocol/sdk/types.js";

export const RIIC_MCP_SERVER_INSTRUCTIONS = [
  "你是接入「可露希尔基建终端（RIIC-Web）」开放 API 的助手。请遵循以下调用规范以节省用户积分并避免并发冲突：",
  "1. 免费只读优先：优先使用 0 积分工具（get_account_info、resolve_operator、query_skills、kb_route、kb_read、load_agent_skill、preview_solve_defaults、diagnose_account）核对干员名、默认配置、知识库与余额，再决定是否调用收费工具。",
  "2. 收费工具调用前确认：calculate_recruitment / calculate_mastery / analyze_daily_production 默认 0.1 积分/次，solve_schedule 默认 1 积分/次（以工具描述中实时标注的积分为准）。调用 solve_schedule 前务必先调 preview_solve_defaults 确认布局与干员池来源，且切勿并发发送多个 solve_schedule 请求。",
  "3. 自定义干员池：若用户提供了本地 MAA 导出文件（Arknights_OperBox_Export.json），可直接把干员数组传入 operbox 参数，无需上传到云端。",
  "4. 错误恢复：遇到 402（积分不足）应告知余额并引导前往站点 /billing；遇到 409/429 请严格等待 Retry-After 后再重试，切勿循环猛刷；遇到 5xx 可告知用户失败扣费已自动退还。",
].join("\n");

export function listRiicPrompts(): Prompt[] {
  return [
    {
      name: "riic_schedule_workflow",
      description: "《明日方舟》基建排班标准工作流：先免费预览默认配置与余额，确认参数后再执行 1 积分排班求解。",
      arguments: [
        {
          name: "goal",
          description: "用户的排班目标（例如：243 常规均衡 / 333 搓玉 / 偏重龙门币，以及是否需要导出 MAA JSON）",
          required: false,
        },
      ],
    },
    {
      name: "riic_base_qa",
      description: "基建技能与机制问答工作流（纯免费只读）：按 kb_route -> kb_read -> query_skills 顺序检索权威资料。",
      arguments: [
        {
          name: "question",
          description: "想查询的基建技能、组合体系或干员机制问题",
          required: true,
        },
      ],
    },
    {
      name: "riic_calc_workflow",
      description: "公招词条、专精训练或三日报表日产出分析工作流：先免费消歧干员，再按需调用 0.1 积分计算工具。",
      arguments: [
        {
          name: "task",
          description: "需要计算的内容（例如：公招词条列表、目标专精干员与等级、或三日报表数据）",
          required: true,
        },
      ],
    },
  ];
}

export function getRiicPrompt(
  name: string,
  args: Record<string, string> = {},
): GetPromptResult {
  if (name === "riic_schedule_workflow") {
    const goal = args.goal?.trim() || "请先了解用户的基建布局、换班节奏和偏好。";
    return {
      description: "RIIC 基建排班求解标准流程",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `用户排班需求：${goal}`,
              "请严格按以下顺序调用 RIIC-MCP 工具：",
              "1) 先调用免费的 `get_account_info` 检查积分余额与云端 MAA 干员池状态，同时调用 `preview_solve_defaults` 查看默认布局、配方与干员来源；",
              "2) 向用户简要确认布局预设（如 243/252/153/333/342）、场景（balanced/orundum/money）、换班节奏、干员池来源（云端 MAA / 用户提供的 operbox JSON / 示例全精二）以及是否需要 `includeMaa: true`，并说明 `solve_schedule` 的单次积分费用；",
              "3) 确认后仅发起一次 `solve_schedule`（不要并发调用），返回后重点总结日均效率、关键班次安排及本次扣费/剩余积分。",
            ].join("\n"),
          },
        },
      ],
    };
  }

  if (name === "riic_base_qa") {
    const question = args.question?.trim() || "基建排班常见体系与干员技能说明";
    return {
      description: "RIIC 免费只读知识库与技能问答流程",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `用户问题：${question}`,
              "本流程全程只使用 0 积分免费工具：",
              "1) 涉及具体干员别名或身份不明时先调用 `resolve_operator`；",
              "2) 查机制/体系/配队原理先调用 `kb_route` 找到最相关文档路径，再用 `kb_read` 分页读取正文；",
              "3) 查干员具体技能原文与解锁练度调用 `query_skills`；",
              "4) 基于工具返回的一手数据作答，不要凭记忆编造基建技能数值。",
            ].join("\n"),
          },
        },
      ],
    };
  }

  if (name === "riic_calc_workflow") {
    const task = args.task?.trim() || "执行公招、专精或日产出精确计算";
    return {
      description: "RIIC 公招 / 专精 / 日产出分析流程",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `用户计算需求：${task}`,
              "请按以下步骤操作：",
              "1) 若涉及专精干员名称或别称，先用免费的 `resolve_operator` 确认规范中文名与专精资格；",
              "2) 根据任务选择对应收费分析工具（默认 0.1 积分/次）：公招用 `calculate_recruitment`，专精用 `calculate_mastery`，三日基建报表分析用 `analyze_daily_production`；",
              "3) 如用户提供了本地 MAA 干员池 JSON，请通过 `operbox` 字段传入；",
              "4) 展示清晰结论，并顺带告知本次扣费与剩余积分。",
            ].join("\n"),
          },
        },
      ],
    };
  }

  throw new Error(`未知 Prompt 模板：${name}`);
}
