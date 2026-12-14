import "@tanstack/react-start/server-only";

import { readFile } from "node:fs/promises";
import path from "node:path";
import type { KnowledgePort, KnowledgeSource } from "@riic/agent-tools-arknights";

import { agentKnowledgeDir } from "./config.ts";
import { loadAgentSkillManifest, loadKnowledgePolicy, readAgentSkill, type AgentSkill } from "./knowledge-policy.ts";
import { resourceKnowledgeFile, resourceSkill, type AgentResourcePolicy } from "./resource-policy.ts";

const UNAVAILABLE_POLICY = "知识服务暂不可用。继续执行已有计算工具；需要知识核实的问题只说明暂时无法核实，不声称没有规则，不编造技能或数值。";

/** Knowledge corpus of one request: the published `resources` version, or the configured clone. */
export function createKnowledgeSource(resources?: AgentResourcePolicy): KnowledgeSource {
  if (resources) {
    return {
      cacheKey: `resources:${resources.knowledge.version}`,
      readIndex: async file => resourceKnowledgeFile(resources, file),
      readDoc: async relativePath => resourceKnowledgeFile(resources, relativePath),
      loadSkill: async id => resourceSkill(resources, id),
    };
  }
  const root = agentKnowledgeDir();
  if (!root) {
    const unavailable = async (): Promise<never> => {
      throw new Error("知识库目录未配置：请在环境变量 AGENT_KB_DIR 中指向本地克隆的 RIIC-knowledge 仓库（外部仓库，不随本仓库分发）。");
    };
    return { readIndex: unavailable, readDoc: unavailable, loadSkill: unavailable };
  }
  const resolved = path.resolve(root);
  const contained = (relativePath: string) => {
    const target = path.resolve(resolved, relativePath);
    if (!target.startsWith(resolved.endsWith(path.sep) ? resolved : resolved + path.sep)) throw new Error("知识库路径越界，已拒绝读取。");
    return target;
  };
  return {
    cacheKey: `fs:${resolved}`,
    // Never expose system errors (absolute paths) to the model.
    readIndex: async file => readFile(contained(file), "utf-8").catch(() => {
      throw new Error("知识库不可用：无法读取知识库索引，请检查 AGENT_KB_DIR 是否指向有效的 RIIC-knowledge 克隆。");
    }),
    readDoc: async relativePath => {
      if (!relativePath.toLowerCase().endsWith(".md")) throw new Error("知识库工具只能读取 .md 文档。");
      return readFile(contained(relativePath), "utf-8").catch(() => {
        throw new Error(`读取失败：${relativePath} 不存在或无法读取。可用 kb_route 重新定位。`);
      });
    },
    loadSkill: id => readAgentSkill(resolved, id),
  };
}

export function agentKnowledgePort(resources?: AgentResourcePolicy): KnowledgePort {
  const source = createKnowledgeSource(resources);
  return { forContext: () => source };
}

/** Shared knowledge rules and the enabled task-guide manifest; injected only while `knowledge-rag` is active. */
export async function knowledgeRulePrompt(resources?: AgentResourcePolicy): Promise<string> {
  const root = agentKnowledgeDir();
  const [policy, skills]: [string, AgentSkill[]] = await Promise.all([
    resources ? resources.knowledge.policy : loadKnowledgePolicy(root).catch(() => UNAVAILABLE_POLICY),
    resources
      ? resources.skills.filter(skill => skill.enabled).map(skill => ({ id: skill.id, title: skill.title, path: "", purpose: skill.purpose }))
      : loadAgentSkillManifest(root).catch(() => []),
  ]);
  const guides = skills.length
    ? `\n\n## 按需任务指引\n${skills.map(skill => `- ${skill.id}（${skill.title}）：${skill.purpose}`).join("\n")}\n使用 load_agent_skill 按 id 加载，流程不作为事实来源；简单计算无需加载。`
    : "";
  return `${policy}${guides}`;
}
