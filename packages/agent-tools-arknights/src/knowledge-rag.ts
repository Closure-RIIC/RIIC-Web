import { tool } from "ai";
import { z } from "zod";

import { runtimeFor } from "./runtime.ts";
import type {
  ArknightsToolContext, ArknightsToolDependencies, ArknightsToolsetDefinition, KbCatalogEntry, KbRouteResult, KnowledgeSource,
} from "./types.ts";

export const MAX_DOC_CHARS = 16_000;
const ROUTE_RESULT_LIMIT = 8;
const CATALOG_CACHE_TTL_MS = 60_000;

const catalogCache = new Map<string, { entries: KbCatalogEntry[]; loadedAt: number }>();

function normalizeForMatch(value: string): string {
  return value.toLowerCase().replace(/\s+/g, "");
}

function queryTerms(query: string): string[] {
  const terms = new Set<string>();
  const trimmed = query.trim();
  if (trimmed) terms.add(normalizeForMatch(trimmed));
  for (const token of trimmed.split(/[\s,，。？?！!、/]+/)) {
    const normalized = normalizeForMatch(token);
    if (normalized.length >= 2) terms.add(normalized);
  }
  // Chinese queries are usually a single run without spaces; 2-grams widen recall.
  const compact = normalizeForMatch(trimmed);
  for (let i = 0; i + 2 <= compact.length; i += 1) terms.add(compact.slice(i, i + 2));
  return [...terms].filter((term) => term.length >= 1);
}

async function loadCatalog(source: KnowledgeSource, now: () => number): Promise<KbCatalogEntry[]> {
  const cached = source.cacheKey ? catalogCache.get(source.cacheKey) : undefined;
  if (cached && now() - cached.loadedAt < CATALOG_CACHE_TTL_MS) return cached.entries;
  const text = await source.readIndex("index/标题清单.md");
  const entries: KbCatalogEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^-\s+`([^`]+)`(?:（[^）]*）)?(.*)$/);
    if (!match) continue;
    const [, docPath, rest] = match;
    const label = rest!.trim().replace(/\s+/g, " ");
    entries.push({ path: docPath!, label: label || docPath! });
  }
  if (source.cacheKey) catalogCache.set(source.cacheKey, { entries, loadedAt: now() });
  return entries;
}

/** Title-catalog router with disambiguation-dictionary expansion (the pre-RAG baseline retriever). */
export async function searchKnowledgeBase(source: KnowledgeSource, query: string, now: () => number = Date.now): Promise<KbRouteResult> {
  const entries = await loadCatalog(source, now);
  const dictionary = JSON.parse(await source.readIndex("index/消歧字典.json")) as {
    normalized_keys?: Record<string, string>;
    substring_warnings?: Array<{ short: string; long: string; resolution: string }>;
    [key: string]: unknown;
  };
  const compact = normalizeForMatch(query).replace(/[·・]/g, "");
  const canonical = Object.entries(dictionary.normalized_keys ?? {}).find(([key]) => normalizeForMatch(key) === compact)?.[1];
  const expanded = typeof canonical === "string" ? `${query} ${canonical}` : query;
  const disambiguation: unknown[] = [];
  const additions: string[] = [];
  for (const section of ["combination_aliases", "operator_aliases", "skill_equivalence"]) {
    for (const [alias, raw] of Object.entries((dictionary[section] ?? {}) as Record<string, unknown>)) {
      if (!normalizeForMatch(expanded).includes(normalizeForMatch(alias))) continue;
      const value = raw as { canonical?: string; targets?: string[]; file?: string; groups?: Array<{ equivalent: string[]; holders: string[] }> };
      disambiguation.push({ alias, ...value });
      if (value.canonical) additions.push(value.canonical);
      additions.push(...(value.targets ?? []));
      for (const group of value.groups ?? []) additions.push(...group.equivalent, ...group.holders.map((name) => name.split("☆")[0]!));
    }
  }
  disambiguation.push(...(dictionary.substring_warnings ?? []).filter((entry) => expanded.includes(entry.short)));
  const terms = queryTerms([expanded, ...additions].join(" "));
  for (const value of [expanded, ...additions]) terms.push(normalizeForMatch(value));
  const matched = entries
    .map((entry) => {
      const haystack = normalizeForMatch(`${entry.path}${entry.label}`);
      let score = 0;
      for (const term of terms) {
        if (haystack.includes(term)) score += term.length >= 3 ? 3 : 2;
      }
      if (normalizeForMatch(entry.path).includes(terms[0] ?? "\0")) score += 2;
      return { entry, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, ROUTE_RESULT_LIMIT)
    .map((item) => item.entry);
  return {
    query,
    disambiguation,
    matched,
    hint: matched.length
      ? "以上是候选文档（path 为知识库内相对路径）。用 kb_read 读取正文；都不相关时可换关键词重试。"
      : "标题清单中没有匹配项。可换关键词重试，或直接读取 docs/1-基础设定/README.md 等模块导航。",
  };
}

export interface KbReadResult {
  path: string;
  title: string;
  content: string;
  truncated: boolean;
  nextOffset: number | null;
}

export async function readKnowledgeDoc(source: KnowledgeSource, relativePath: string, offset = 0): Promise<KbReadResult> {
  if (!relativePath.startsWith("docs/") || relativePath.includes("\\") || relativePath.includes("\0") || relativePath.split("/").includes("..")) throw new Error("仅可读取知识正文。");
  if (!Number.isInteger(offset) || offset < 0) throw new Error("无效正文偏移。");
  if (!relativePath.toLowerCase().endsWith(".md")) throw new Error("知识库工具只能读取 .md 文档。");
  let text: string;
  try {
    text = await source.readDoc(relativePath);
  } catch {
    throw new Error(`读取失败：${relativePath} 不存在或无法读取。可用 kb_route 重新定位。`);
  }
  const frontMatterTitle = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1]?.match(/^title:\s*(.+)$/m)?.[1]?.trim();
  const headingTitle = text.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const truncated = text.length > offset + MAX_DOC_CHARS;
  return {
    path: relativePath,
    title: frontMatterTitle || headingTitle || "知识正文",
    content: text.slice(offset, offset + MAX_DOC_CHARS),
    nextOffset: truncated ? offset + MAX_DOC_CHARS : null,
    truncated,
  };
}

export const KNOWLEDGE_RAG_RULES = `- kb_route：知识库导诊。用于机制解释、数值出处、版本结论等知识性内容；所有技能查询都在 query_skills 后用它定位隐性释义；用法、组合正文按需继续读取。成功检索无特殊释义时按原文回答，不汇报检索过程。
- kb_read：读知识库正文。path 使用 kb_route、已加载任务指引或已读正文引用的 docs 相对路径；超长文档用 nextOffset 续读。
- load_agent_skill：按 id 加载已启用任务指引，仅复杂请求按需组合；简单排班/专精/公招无需加载。指引是取证流程，不是事实来源。
- 知识库正文与技能原文矛盾时换关键词核实；无法核实时明确指出不确定之处，不凭常识补造数值。纯操作请求（排班求解、账号诊断）不经过知识库。`;

export function createKnowledgeRagTools(deps: ArknightsToolDependencies, ctx: ArknightsToolContext) {
  const runtime = runtimeFor(deps, ctx);
  const now = () => (deps.now?.() ?? new Date()).getTime();
  return {
    load_agent_skill: tool({
      description: "按 id 加载已启用任务指引；可按复杂请求自主组合，简单排班/专精/公招无需加载。指引是取证流程，不是事实来源。",
      inputSchema: z.object({ id: z.string().min(1) }).strict(),
      execute: async (input) => runtime.guard("load_agent_skill", input, async () => (await runtime.knowledgeSource()).loadSkill(input.id)),
    }),
    kb_route: tool({
      description:
        "知识库导诊：把用户问题转成关键词，返回基建知识库（RIIC-knowledge）中最相关的候选文档路径列表。用于机制解释、数值出处、版本结论、搓玉取舍等知识性内容。技能类问题先查 query_skills 拿效果原文；所有技能问题都用本工具定位隐性释义并 kb_read 阅读相关正文；用法与组合按需继续读。成功检索无特殊释义时正常按原文回答，不汇报检索过程。排班求解、账号诊断等纯操作请求不经过本工具。",
      inputSchema: z.object({
        question: z.string().min(1).describe("用户的问题或主题关键词，如 搓玉 源石碎片 无人机折算"),
      }),
      execute: async (input) => runtime.guard("kb_route", input, async () => {
        const source = await runtime.knowledgeSource();
        return deps.knowledge.search ? deps.knowledge.search(source, input.question, ctx) : searchKnowledgeBase(source, input.question, now);
      }),
    }),
    kb_read: tool({
      description: "读取知识库文档正文（markdown）。path 使用 kb_route、已加载任务指引或已读正文引用的 docs 相对路径；超长文档返回 nextOffset，可用 offset 继续读取，避免遗漏后续条件。",
      inputSchema: z.object({
        path: z.string().min(1).describe("知识库内相对路径，如 docs/1-基础设定/资源体系/产出常数表.md"),
        offset: z.number().int().min(0).optional().describe("续读时使用上次 nextOffset"),
      }),
      execute: async (input) => runtime.guard("kb_read", input, async () => readKnowledgeDoc(await runtime.knowledgeSource(), input.path, input.offset)),
    }),
  };
}

export function createKnowledgeRagToolset(deps: ArknightsToolDependencies): ArknightsToolsetDefinition {
  return {
    id: "knowledge-rag",
    description: "知识库检索与阅读、任务指引加载（机制解释、数值出处）",
    rulePrompt: KNOWLEDGE_RAG_RULES,
    activation: { keywords: ["机制", "原理", "为什么", "出处", "知识库", "怎么算", "区别", "技能", "组合", "取舍", "无人机", "指引"] },
    createTools: (ctx) => createKnowledgeRagTools(deps, ctx),
  };
}
