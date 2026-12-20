import "@tanstack/react-start/server-only";

import { createHash } from "node:crypto";
import { assemblePrompt } from "@riic/agent-core/runtime/prompt";
import { readFile } from "node:fs/promises";
import { agentKnowledgeDir } from "./config.ts";
import { loadKnowledgePolicy, loadAgentSkillManifest } from "./knowledge-policy.ts";
import type { AgentResourcePolicy } from "./resource-policy.ts";

// 人格卡（可露希尔等）存放在独立的外部仓库，不随本仓库分发；
// 运行时通过 AGENT_PERSONA_CARD 指向本地克隆中的卡片文件加载。
const FALLBACK_PERSONA = `# 助理

你是本站（可露希尔基建终端）的助理，以简体中文口语协助博士处理罗德岛基建问题。
保持专业、简洁、自然的助理语气。`;

import { DEFAULT_AGENT_SYSTEM_PROMPT, baseRules } from "@riic/agent-tools-arknights";
export { DEFAULT_AGENT_SYSTEM_PROMPT };

let personaCache: { body: string; loadedAt: number } | null = null;
const PERSONA_CACHE_TTL_MS = 60_000;

export async function loadPersonaBody(override?: string): Promise<string> {
  if (override?.trim()) return override.trim().slice(0, 36_000);
  const cardPath = process.env.AGENT_PERSONA_CARD?.trim();
  if (!cardPath) return FALLBACK_PERSONA;
  if (personaCache && Date.now() - personaCache.loadedAt < PERSONA_CACHE_TTL_MS) {
    return personaCache.body;
  }
  try {
    const body = await readFile(cardPath, "utf-8");
    personaCache = { body, loadedAt: Date.now() };
    return body;
  } catch {
    return FALLBACK_PERSONA;
  }
}

// Older resource snapshots stored the entire built-in template. Suppress
// only its exact normalized digest. Preserve all administrator-written rules.
const legacyTemplates = new Set([
  "0a1f2ead679feeb7a1d13782eaf703fd8270a343b35d10acfd24287b74ed3aa8",
  "7bc737171cd19de75646008bff22ab0cb51a1ed15d5e7347e2258feffb05b1e4",
]);

export async function buildAgentSystemPrompt(personaOverride?: string | null, resources?: AgentResourcePolicy) {
  const persona = personaOverride === null ? "" : personaOverride?.trim() || (resources ? resources.defaultPersona : await loadPersonaBody());
  const configured = resources?.systemPrompt.replaceAll("\r\n", "\n").trim();
  const custom = configured && configured !== baseRules && !legacyTemplates.has(createHash("sha256").update(configured).digest("hex"))
    ? "\n" + configured : "";
  return assemblePrompt({ core: baseRules + custom, persona });
}

export async function toolGuidance(resources?: AgentResourcePolicy) {
  const root = agentKnowledgeDir();
  const [policy, manifest] = await Promise.all([
    resources ? resources.knowledge.policy : loadKnowledgePolicy(root).catch(() => "知识服务暂不可用。需要知识核实的问题只说明暂时无法核实。"),
    resources ? resources.skills.filter(skill => skill.enabled) : loadAgentSkillManifest(root).catch(() => []),
  ]);
  const directory = manifest.map(skill => `- ${skill.id}（${skill.title}）：${skill.purpose}`).join("\n");
  return directory ? `${policy}\n\n## 按需任务指引\n${directory}\n使用 load_agent_skill 按 id 加载，流程不作为事实来源；简单计算无需加载。` : policy;
}
