import { agentCloudRequest } from "@/app/api/agent/cloud/route";
import { readThreadPage } from "@/server/agent/cloud";

export function GET(request: Request) {
  return agentCloudRequest(request, "/api/agent/threads", userId => readThreadPage(userId, new URL(request.url).searchParams));
}
