import { readJsonBody } from "@riic/platform-server/api-contract";
import { agentCloudRequest } from "@/app/api/agent/cloud/route";
import { deleteL1Memory, editL1Memory } from "@/server/agent/cloud";

export function PATCH(request: Request, id: string) {
  return agentCloudRequest(request, "/api/agent/memory/[id]", async userId => editL1Memory(userId, id, await readJsonBody(request, 4096)));
}

export function DELETE(request: Request, id: string) {
  return agentCloudRequest(request, "/api/agent/memory/[id]", userId => deleteL1Memory(userId, id, new URL(request.url).searchParams));
}
