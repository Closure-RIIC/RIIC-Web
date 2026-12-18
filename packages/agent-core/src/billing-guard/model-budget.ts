import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import type { ModelCallBudget } from "./rate-policy.ts";
import { AGENT_MAX_OUTPUT_TOKENS } from "../gateway/execution-limits.ts";

type BudgetSelection = Pick<ModelCallBudget, "provider" | "model" | "routes"> & {
  vision: boolean;
  maxImages: number;
  imageTokensPerImage: number;
};

/** Reserve text separately from image transport bytes, using the selected budget policy. */
export function modelCallBudget(selection: BudgetSelection, params: Pick<LanguageModelV4CallOptions, "prompt" | "tools" | "maxOutputTokens">): ModelCallBudget {
  let images = 0;
  const prompt = params.prompt.map(message => ({ ...message,
    content: Array.isArray(message.content) ? message.content.map(part => {
      if (part.type !== "file") return part;
      if (!part.mediaType.startsWith("image/")) throw new Error("Unsupported model attachment");
      images++;
      return { type: "file", mediaType: part.mediaType, image: "reserved-separately" };
    }) : message.content,
  }));
  // Only real message file parts are replaced. Arbitrary JSON in tool results
  // and schemas must retain its text budget even if it contains a type=file key.
  const serialized = JSON.stringify({ prompt, tools: params.tools });
  const textBytes = Buffer.byteLength(serialized);
  if (textBytes > 512_000) {
    throw Object.assign(new Error("Model request exceeds budget limits"), { name: "AgentAccountingError", code: "budget_limit" });
  }
  const textTokens = textBytes + 8192;
  if (images && (!selection.vision || !Number.isSafeInteger(selection.maxImages) || images > selection.maxImages
    || !Number.isSafeInteger(selection.imageTokensPerImage) || selection.imageTokensPerImage <= 0)) throw new Error("Image budget is not configured");
  const inputTokens = textTokens + (images ? images * selection.imageTokensPerImage : 0);
  if (!Number.isSafeInteger(inputTokens)) throw new Error("Invalid model token reservation");
  return {
    provider: selection.provider, model: selection.model, ...(selection.routes ? { routes: selection.routes } : {}),
    ...(images ? { imageCount: images, imageTokensPerImage: selection.imageTokensPerImage } : {}),
    inputTokens, maxOutputTokens: params.maxOutputTokens ?? AGENT_MAX_OUTPUT_TOKENS,
  };
}
