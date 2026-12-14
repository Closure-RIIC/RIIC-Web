import "@tanstack/react-start/server-only";

import { readKnowledgeDoc as readDocFromSource, searchKnowledgeBase as searchFromSource, type KbCatalogEntry, type KbRouteResult } from "@riic/agent-tools-arknights";
import { createKnowledgeSource } from "./knowledge-source.ts";
import type { AgentResourcePolicy } from "./resource-policy.ts";

export type { KbCatalogEntry, KbRouteResult };

export interface KbReadResult {
  path: string;
  title: string;
  content: string;
  truncated: boolean;
  nextOffset: number | null;
}

export async function searchKnowledgeBase(query: string, resources?: AgentResourcePolicy): Promise<KbRouteResult> {
  return searchFromSource(createKnowledgeSource(resources), query);
}

export async function readKnowledgeDoc(relativePath: string, offset = 0, resources?: AgentResourcePolicy): Promise<KbReadResult> {
  return readDocFromSource(createKnowledgeSource(resources), relativePath, offset);
}
