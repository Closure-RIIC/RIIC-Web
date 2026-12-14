import { readJsonBody } from "@riic/platform-server/api-contract";
import { agentCloudRequest } from "@/app/api/agent/cloud/route";
import { importLocalThread } from "@/server/agent/cloud";

export function POST(request: Request) {
  return agentCloudRequest(request, "/api/agent/threads/import-local", async userId =>
    importLocalThread(userId, await readJsonBody(request, 1024 * 1024)));
}
