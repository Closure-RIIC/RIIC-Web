import { agentCloudRequest } from "@/app/api/agent/cloud/route";
import { readThreadDetail } from "@/server/agent/cloud";

export function GET(request: Request, threadId: string) {
  const scope = new URL(request.url).searchParams.get("scope") ?? undefined;
  return agentCloudRequest(request, "/api/agent/threads/[threadId]", userId => readThreadDetail(userId, threadId, scope));
}
