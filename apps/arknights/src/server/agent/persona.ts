import "@tanstack/react-start/server-only";

import { readFile } from "node:fs/promises";
import { CORE_RULES, DEFAULT_PERSONA } from "@riic/agent-core/prompts";

/** Core rules default exported for admin resource import (`resources.ts`). */
export const DEFAULT_AGENT_SYSTEM_PROMPT = CORE_RULES;

let personaCache: { body: string; loadedAt: number } | null = null;
const PERSONA_CACHE_TTL_MS = 60_000;

export async function loadPersonaBody(override?: string): Promise<string> {
  if (override?.trim()) return override.trim().slice(0, 36_000);
  const cardPath = process.env.AGENT_PERSONA_CARD?.trim();
  if (!cardPath) return DEFAULT_PERSONA;
  if (personaCache && Date.now() - personaCache.loadedAt < PERSONA_CACHE_TTL_MS) {
    return personaCache.body;
  }
  try {
    const body = await readFile(cardPath, "utf-8");
    personaCache = { body, loadedAt: Date.now() };
    return body;
  } catch {
    return DEFAULT_PERSONA;
  }
}
