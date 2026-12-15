import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import type { ResolvedAgentModel } from "./model-registry.ts";

/**
 * Facts about one provider call, handed to the host billing hook before the call starts.
 * The core does not price anything: the host's rate policy turns these facts into a hold.
 */
export interface ModelCallEstimate {
  /** UTF-8 bytes of the serialized prompt + tool schemas, with image payloads excluded. */
  promptBytes: number;
  imageCount: number;
  maxOutputTokens: number;
}

export class ModelCapabilityError extends Error {
  constructor(message: string) { super(message); this.name = "ModelCapabilityError"; }
}

const encoder = new TextEncoder();

/** Gate capabilities (vision / image count) and describe the call for the billing hook. */
export function estimateModelCall(model: ResolvedAgentModel, params: Pick<LanguageModelV4CallOptions, "prompt" | "tools" | "maxOutputTokens">): ModelCallEstimate {
  let imageCount = 0;
  const prompt = params.prompt.map(message => ({
    ...message,
    content: Array.isArray(message.content) ? message.content.map(part => {
      if (part.type !== "file") return part;
      if (!part.mediaType.startsWith("image/")) throw new ModelCapabilityError("Unsupported model attachment");
      imageCount++;
      return { type: "file", mediaType: part.mediaType };
    }) : message.content,
  }));
  if (imageCount && (!model.capabilities.vision || imageCount > (model.maxImages ?? 0))) throw new ModelCapabilityError("Selected model cannot accept these images");
  const promptBytes = encoder.encode(JSON.stringify({ prompt, tools: params.tools ?? [] })).byteLength;
  return { promptBytes, imageCount, maxOutputTokens: Math.min(params.maxOutputTokens ?? model.maxOutputTokens, model.maxOutputTokens) };
}
