import "@tanstack/react-start/server-only";

import { tool } from "ai";
import { z } from "zod";

import {
  PROFILE_CONSTRAINT_KEYS,
  applyProfileUpdate,
  completePlanStep,
  createProfilePlan,
  describeUserProfile,
  negatedPreferencesInText,
  reconcileProfileWithUserText,
  searchProfileFacts,
  renderProfileBrief,
  setPlanStatus,
} from "./core.ts";
import { USER_PROFILE_UNAVAILABLE_PROMPT, formatUserProfilePrompt, userProfileConstraintHint, userProfileVocabularyHint } from "./prompt.ts";
import { countArchivedMemories, deleteUserMemory, loadUserProfile, loadUserProfileWithArchive, updateUserProfile } from "./store.ts";
import { profileTagAliases } from "./vocab-source.ts";

/**
 * 每轮对话注入系统提示词的画像片段。读失败时降级为"画像不可用"，绝不阻断对话。
 * 只有本轮需要主动追问冲突（要记录询问时间）时才写库。
 */
export async function userProfilePrompt(userId: string, now = new Date(), latestUserText = ""): Promise<string> {
  try {
    const profile = await loadUserProfile(userId);
    // 先用博士本轮原话校正画像（他否定了哪条已有偏好），再渲染；只有确实要改时才加锁写库。
    const mentionsExisting = latestUserText
      ? negatedPreferencesInText(latestUserText).some((id) => profile.tags.some((tag) => tag.id === id))
      : false;
    let brief = mentionsExisting ? null : renderProfileBrief(profile, now);
    if (!brief || brief.changed) {
      brief = await updateUserProfile(userId, (locked) => {
        const demoted = mentionsExisting ? reconcileProfileWithUserText(locked, latestUserText, now) : [];
        const fresh = renderProfileBrief(locked, now);
        return { changed: fresh.changed || demoted.length > 0, result: fresh };
      });
    }
    return formatUserProfilePrompt(brief);
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "agent_user_profile_unavailable", userId, message: error instanceof Error ? error.message : String(error) }));
    return USER_PROFILE_UNAVAILABLE_PROMPT;
  }
}

type Guard = <T>(name: string, input: unknown, run: () => Promise<T>) => Promise<T | { error: string }>;

const evidence = z.enum(["stated", "behavior"]);

/** 计划工具的统一返回形状：分支里 id/steps 可有可无，显式声明避免联合类型推断打架。 */
type PlanToolResult = { ok: boolean; id?: string; steps?: string[]; error?: string };

/** 取对话里最后一条用户消息的纯文本（UIMessage 结构；取不到就返回空串）。 */
export function latestUserMessageText(messages: ReadonlyArray<{ role?: string; parts?: ReadonlyArray<{ type?: string; text?: unknown }> }>): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user" || !Array.isArray(message.parts)) continue;
    return message.parts.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text as string).join("\n").slice(0, 2000);
  }
  return "";
}

export function buildUserProfileTools(userId: string, guard: Guard, latestUserText = "") {
  return {
    update_user_profile: tool({
      description:
        "写入博士的长期画像。约束只写本人明说的硬条件（不从行为推断）；偏好写词表 id，博士说的用 stated，在你给的候选里选的用 behavior；" +
        "词表外但长期有用的情况写 facts。改口：约束直接写新值，旧偏好放 removePreferences，旧事实放 retireFacts。" +
        "返回里没出现在 saved 的就是没写成，不能说已记下或已删除。" +
        `约束键：${userProfileConstraintHint()}。偏好 id：${userProfileVocabularyHint()}。`,
      inputSchema: z.object({
        constraints: z.object({
          dailyLoginMax: z.number().int().optional(),
          sessionMinutes: z.number().int().optional(),
          shiftChangeAllowed: z.boolean().optional(),
          thirdPartyToolAllowed: z.boolean().optional(),
          device: z.enum(["pc", "mobile", "both"]).optional(),
          sanityPotionAllowed: z.boolean().optional(),
          droneAllowed: z.boolean().optional(),
          mustKeepMood: z.boolean().optional(),
        }).optional(),
        clearConstraints: z.array(z.enum(PROFILE_CONSTRAINT_KEYS as [string, ...string[]])).max(8).optional()
          .describe("撤销的约束键"),
        preferences: z.array(z.object({
          id: z.string().min(1).describe("词表 id"),
          evidence: evidence.optional(),
        })).max(8).optional(),
        removePreferences: z.array(z.string().min(1)).max(8).optional()
          .describe("删除的偏好 id（改口或要求忘掉）"),
        facts: z.array(z.object({
          text: z.string().min(1).max(80).describe("一句话，≤60 字，不含数字"),
          gist: z.string().min(1).max(24).optional()
            .describe("超过 12 字时填：≤12 字概括，保留否定与转折（如「以前爱肉鸽，现已不玩」）"),
          tags: z.array(z.string().min(1).max(24)).max(6).optional()
            .describe("2–6 个标签，用于日后检索：干员、组合、技能、布局、设施、资源名，或 topic:base/roster/farm/economy/habit；俗称会自动归一"),
          topic: z.enum(["base", "roster", "farm", "economy", "account", "habit"]).optional(),
          evidence: evidence.optional(),
        })).max(5).optional(),
        retireFacts: z.array(z.string().min(1)).max(5).optional().describe("要作废的旧事实原文或 id（改口/要求忘掉）"),
        resolveConflict: z.object({
          id: z.string().min(1).optional(),
          keep: z.string().min(1).describe("博士选择保留的偏好 id"),
        }).optional().describe("博士回答了待澄清二选一时填写"),
      }),
      execute: async (input) => guard("update_user_profile", input, async () => {
        const now = new Date();
        const aliases = profileTagAliases();
        const result = await updateUserProfile(userId, (profile) => {
          const update = applyProfileUpdate(profile, input, now, aliases, latestUserText);
          return { changed: update.changed, result: update };
        }, { withArchive: !!(input.facts?.length || input.retireFacts?.length) });
        return {
          saved: result.saved,
          rejected: result.rejected,
          newConflicts: result.newConflicts,
          note: result.newConflicts.length
            ? "出现了自述与实际选择不一致的偏好，之后在合适时机用一个具体的二选一问清。"
            : undefined,
        };
      }),
    }),

    update_plan: tool({
      description:
        "跨对话的长期计划（跨周的目标才建）。create 需 kind/title/goal，steps 给 2–5 个能验证做没做的动作；" +
        "step 标记第 N 步完成（全部完成自动结项）；status 暂停或放弃（放弃时在 goal 补原因）。" +
        "expected 是当时的约定，引用时说明「按当时口径」。最多 3 个进行中，满了先问博士归档哪个。",
      inputSchema: z.object({
        action: z.enum(["create", "step", "status"]),
        id: z.string().min(1).optional(),
        kind: z.enum(["base", "roster", "farm", "economy"]).optional(),
        title: z.string().min(1).max(24).optional(),
        goal: z.string().min(1).max(60).optional(),
        expected: z.string().max(40).optional(),
        steps: z.array(z.string().min(1).max(30)).max(5).optional(),
        step: z.number().int().min(1).max(5).optional(),
        status: z.enum(["active", "paused", "done", "abandoned"]).optional(),
      }),
      execute: async (input) => guard("update_plan", input, async () => {
        const now = new Date();
        return updateUserProfile<PlanToolResult>(userId, (profile): { changed: boolean; result: PlanToolResult } => {
          if (input.action === "create") {
            const created = createProfilePlan(profile, {
              kind: input.kind,
              title: input.title,
              goal: input.goal,
              expected: input.expected,
              steps: input.steps,
            }, now);
            if ("error" in created) return { changed: false, result: { ok: false, error: created.error } };
            return {
              changed: true,
              result: { ok: true, id: created.plan.id, steps: created.plan.steps.map((step, index) => `${index + 1}. ${step.text}`) },
            };
          }
          if (!input.id) return { changed: false, result: { ok: false, error: "step/status 需要 id" } };
          if (input.action === "step") {
            if (!input.step) return { changed: false, result: { ok: false, error: "step 需要步骤序号" } };
            const ok = completePlanStep(profile, input.id, input.step, now);
            return { changed: ok, result: ok ? { ok: true } : { ok: false, error: `计划 ${input.id} 或第 ${input.step} 步不存在` } };
          }
          if (!input.status) return { changed: false, result: { ok: false, error: "status 需要一个状态值" } };
          const ok = setPlanStatus(profile, input.id, input.status, now);
          return { changed: ok, result: ok ? { ok: true } : { ok: false, error: `计划 ${input.id} 不存在，或进行中的计划已达上限（重新激活前请先归档一个）` } };
        });
      }),
    }),

    search_user_memory: tool({
      description:
        "检索博士的全部长期记忆（含已归档的旧记忆），按关键词、标签（俗称自动归一）或主题。「已归档/较早」的结果可能过时，引用时说明。",
      inputSchema: z.object({
        query: z.string().max(60).optional().describe("关键词，空格分隔"),
        tags: z.array(z.string().min(1).max(24)).max(6).optional(),
        topic: z.enum(["base", "roster", "farm", "economy", "account", "habit"]).optional(),
        includeRetired: z.boolean().optional().describe("含已被改口替代的旧说法"),
        limit: z.number().int().min(1).max(20).optional(),
      }),
      execute: async (input) => guard("search_user_memory", input, async () => {
        const hits = searchProfileFacts(await loadUserProfileWithArchive(userId), input, new Date(), profileTagAliases());
        return { count: hits.length, results: hits };
      }),
    }),

    read_user_profile: tool({
      description: "读取博士的当前画像（约束、偏好、近期情况、计划、待澄清项），以及已归档旧记忆的条数。",
      inputSchema: z.object({}),
      execute: async () => guard("read_user_profile", {}, async () => ({
        ...describeUserProfile(await loadUserProfile(userId), new Date()),
        archivedMemories: await countArchivedMemories(userId),
      })),
    }),

    forget_all_user_memory: tool({
      description:
        "清空博士的全部画像与记忆（不可恢复）。只有博士本人明确要求「全部忘掉/清空记忆」时才用：" +
        "先向他说明会删除哪些内容并请他确认，得到明确同意后的下一轮再以 confirm=true 调用。删除单条请用 update_user_profile。",
      inputSchema: z.object({ confirm: z.boolean() }),
      execute: async (input) => guard("forget_all_user_memory", input, async () => {
        // 服务端兜底：本轮原话必须明确指向"全部"，避免模型把"忘掉那条"误当成清空。
        const explicit = /全部|所有|一切|清空|全都|统统/.test(latestUserText);
        if (!input.confirm || !explicit) {
          return { done: false, note: "未执行：需要博士在本轮明确说要清空全部记忆，并已确认。请先说明后果并请他确认。" };
        }
        const result = await deleteUserMemory(userId);
        return { done: true, deletedArchived: result.archived, hadProfile: result.hadProfile };
      }),
    }),
  };
}
