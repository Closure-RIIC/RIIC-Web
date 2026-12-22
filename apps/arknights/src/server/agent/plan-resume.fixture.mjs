import { randomUUID } from "node:crypto";
import { register, registerHooks } from "node:module";
import process from "node:process";
import { URL } from "node:url";

// A fresh node process: no shared SDK objects, in-memory saver or chat history.
register("../../../../../scripts/ts-path-loader.mjs", import.meta.url);
registerHooks({ resolve(id, ctx, next) {
  return id === "server-only" ? { shortCircuit: true, url: "data:text/javascript,export{}" } : next(id, ctx);
} });
if (!process.env.DATABASE_URL || process.env.AUTH_INTEGRATION_DATABASE_URL !== process.env.DATABASE_URL ||
    !new URL(process.env.DATABASE_URL).pathname.endsWith("_test") || new URL(process.env.AGENT_GATEWAY_URL).hostname !== "127.0.0.1") {
  throw Error("Isolated test database and loopback gateway required");
}
const { getDatabasePool } = await import("@riic/platform-server/db");
const { gatewayChat } = await import("./gateway-chat.ts");
const { userId, body, policies } = JSON.parse(process.argv[2]);
try {
  const response = await gatewayChat(new globalThis.Request("http://localhost/api/agent/chat"), userId, randomUUID(),
    body, null, undefined, policies);
  const stream = await response.text();
  const events = stream.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
  const text = events.filter(chunk => chunk.type === "text-delta").map(chunk => chunk.delta).join("");
  if (text !== "恢复完成" || events.some(chunk => chunk.type === "error")) throw Error(stream);
} finally {
  await getDatabasePool().end();
}
