import "@tanstack/react-start/server-only";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { getDatabasePool } from "@riic/platform-server/db";

const ARKGACHA_ENDPOINT = "https://arkgacha.kwer.top/backend/api";
const REQUEST_TIMEOUT_MS = 15_000;

type Scope = { owner: string; uid: string; accountId?: string };
type Fields = Record<string, unknown>;
type Job = { queueId: string; deadline: number };
type Progress = { ticket: string; position?: number } | { payload: unknown };

function invalid(message: string): never {
  throw new PublicApiError("AIC-REQ-1001", { message });
}

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown): Fields {
  return isRecord(value) ? value : {};
}

function upstreamError(): PublicApiError {
  return new PublicApiError("AIC-SYS-5000", { status: 502, message: "抽卡分析服务暂不可用，请稍后重试。" });
}

export async function callArkGacha(body: Record<string, string | boolean>): Promise<Fields> {
  const apiKey = process.env.GACHA_API_KEY?.trim();
  const appSecret = process.env.GACHA_APP_SECRET?.trim();
  if (!apiKey || !appSecret) {
    throw new PublicApiError("AIC-SYS-5000", { status: 503, message: "抽卡分析服务暂不可用，请稍后重试。" });
  }

  let response: Response;
  try {
    const fields = { ...body };
    delete fields.sign;
    const sorted = Object.keys(fields).sort().map((key) => {
      const value = fields[key];
      return `${key}=${typeof value === "boolean" ? (value ? "True" : "False") : value}`;
    });
    const sign = createHash("sha256").update(`${sorted.join("&")}&appsecret=${appSecret}`, "utf8").digest("hex");
    const url = new URL(ARKGACHA_ENDPOINT);
    url.searchParams.set("appid", apiKey);
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...fields, sign }),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw upstreamError();
  }

  if (response.status !== 200) {
    // Release the response body without reading untrusted error details.
    void response.body?.cancel().catch(() => {});
    if (response.status === 429) throw new PublicApiError("AIC-RATE-6001");
    throw upstreamError();
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw upstreamError();
  }
  if (!isRecord(payload) || payload.code !== 200 || !isRecord(payload.data)) throw upstreamError();
  return payload.data;
}

function ticketKey() {
  const secret = process.env.SKLAND_SESSION_SECRET;
  if (!secret) throw new PublicApiError("AIC-SYS-5000", { status: 503 });
  return createHash("sha256").update("arkgacha-job-v1:").update(secret).digest();
}

function identity({ owner, uid, accountId }: Scope) {
  return Buffer.from(JSON.stringify([owner, uid, accountId]));
}

// Only a short-lived queue reference travels with the browser, never a game credential.
function seal(scope: Scope, job: Job) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", ticketKey(), iv);
  cipher.setAAD(identity(scope));
  const data = Buffer.concat([cipher.update(JSON.stringify(job)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}

function open(scope: Scope, ticket: string): Job {
  const raw = Buffer.from(ticket, "base64url");
  const key = ticketKey();
  let job: Job;
  try {
    const cipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    cipher.setAAD(identity(scope));
    cipher.setAuthTag(raw.subarray(12, 28));
    job = JSON.parse(Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]).toString("utf8"));
  } catch {
    return invalid("当前角色的同步任务无效，请重新发起同步。");
  }
  if (Date.now() >= job.deadline) invalid("ArkGacha 同步超时，请重新发起同步。");
  return job;
}

async function request(body: Record<string, string | boolean>) {
  // Serialize the start slots across web processes. Release the lock before waiting for HTTP.
  await getDatabasePool().query(
    "select pg_sleep(0.51) from pg_advisory_xact_lock(hashtext($1))",
    ["arkgacha:" + process.env.GACHA_API_KEY],
  );
  return callArkGacha(body);
}

export async function startArkGacha(scope: Scope, body: Fields, roleToken: () => Promise<string>) {
  if (body.consent !== true) invalid("请同意将本次凭据提交给 ArkGacha。");
  if (!process.env.GACHA_API_KEY?.trim() || !process.env.GACHA_APP_SECRET?.trim() || !process.env.SKLAND_SESSION_SECRET) {
    throw new PublicApiError("AIC-SYS-5000", { status: 503, message: "本站尚未配置 ArkGacha 同步。" });
  }
  const token = body.mode === "skland" ? await roleToken()
    : body.mode === "manual" && typeof body.token === "string" ? body.token.trim() : "";
  if (!token) invalid("请提供本次同步所需的玩家凭据。");
  const { queueId } = await request({ cmd: "analyze.submit", token, autoLogout: false, fixRecord: false });
  if (typeof queueId !== "string" || !queueId) invalid("ArkGacha 未返回任务编号。");
  return { ticket: seal(scope, { queueId, deadline: Date.now() + 180_000 }) };
}

export function arkGachaPayload(uid: string, result: Fields, record: Fields): unknown {
  // result.uid and the document's top-level uid can be private IDs. Only use game identity fields here.
  const gameIds = [object(result.userInfo).uid, object(record.userInfo).uid, object(record.info).uid,
    object(object(record.data).info).uid].filter((v) => v !== undefined && v !== null);
  if (!gameIds.length || gameIds.some((id) => String(id) !== uid)) {
    invalid("无法确认 ArkGacha 记录属于当前角色，未写入记录。");
  }
  return record.gacha ?? record.data ?? record;
}

export async function pollArkGacha(scope: Scope, ticket: unknown): Promise<Progress> {
  if (typeof ticket !== "string" || !ticket) invalid("缺少 ArkGacha 同步任务。");
  const { queueId, deadline } = open(scope, ticket);
  const state = await request({ cmd: "analyze.query", queueId });
  if (state.status === "pending" || state.status === "processing") {
    return { ticket, position: typeof state.position === "number" ? state.position : undefined };
  }
  const result = object(state.result);
  if (state.status !== "done" || typeof result.uid !== "string" || !result.uid) {
    invalid("ArkGacha 分析未完成，请核对凭据后重试。");
  }
  if (Date.now() >= deadline) invalid("ArkGacha 同步超时，请重新发起同步。");
  const doc = await request({ cmd: "analyze.result", uid: result.uid });
  return { payload: arkGachaPayload(scope.uid, result, doc) };
}
