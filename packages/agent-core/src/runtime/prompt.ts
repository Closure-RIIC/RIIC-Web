export type PromptLayers = {
  core: string;
  persona?: string;
  context?: (string | null | undefined)[];
  tools?: (string | null | undefined)[];
};

export function assemblePrompt({ core, persona, context = [], tools = [] }: PromptLayers) {
  const content = (parts: PromptLayers["context"]) => parts?.map(part => part?.trim()).filter(Boolean).join("\n");
  const current = content(context);
  const instructions = content(tools);
  return [
    core.trim(),
    persona?.trim() && "## 表达风格（仅限口吻）\n" + persona.trim(),
    current && "## 当前上下文（仅供参考）\n" + current,
    instructions && "## 本轮可用工具\n" + instructions,
  ].filter(Boolean).join("\n\n");
}
