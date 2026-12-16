import "@tanstack/react-start/server-only";
import { createHash } from "node:crypto";
import { PublicApiError } from "@riic/platform-server/api-contract";

const ARKGACHA_ENDPOINT = "https://arkgacha.kwer.top/backend/api";
const REQUEST_TIMEOUT_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function upstreamError(): PublicApiError {
  return new PublicApiError("AIC-SYS-5000", {
    status: 502,
    message: "抽卡分析服务暂不可用，请稍后重试。",
  });
}

export async function callArkGacha(body: Record<string, string | boolean>): Promise<Record<string, unknown>> {
  const apiKey = process.env.GACHA_API_KEY;
  const appSecret = process.env.GACHA_APP_SECRET;
  if (!apiKey?.trim() || !appSecret?.trim()) {
    throw new PublicApiError("AIC-SYS-5000", {
      status: 503,
      message: "抽卡分析服务暂不可用，请稍后重试。",
    });
  }

  let response: Response;
  try {
    const fields = { ...body };
    delete fields.sign;
    const sortedFields = Object.keys(fields).sort().map((key) => {
      const value = fields[key];
      const signingValue = typeof value === "boolean" ? (value ? "True" : "False") : value;
      return `${key}=${signingValue}`;
    });
    const sign = createHash("sha256")
      .update(`${sortedFields.join("&")}&appsecret=${appSecret}`, "utf8")
      .digest("hex");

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
  if (!isRecord(payload) || payload.code !== 200 || !isRecord(payload.data)) {
    throw upstreamError();
  }
  return payload.data;
}
