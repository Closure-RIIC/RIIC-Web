import { readJsonBody } from "@riic/platform-server/api-contract";
import { agentCloudRequest } from "@/app/api/agent/cloud/route";
import { createL1Memory, readMemoryGroups } from "@/server/agent/cloud";

export function GET(request: Request) {
  return agentCloudRequest(request, "/api/agent/memory", userId => readMemoryGroups(userId, new URL(request.url).searchParams));
}

export function POST(request: Request) {
  return agentCloudRequest(request, "/api/agent/memory", async userId => createL1Memory(userId, await readJsonBody(request, 4096)));
}
