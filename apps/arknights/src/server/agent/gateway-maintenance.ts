import "@tanstack/react-start/server-only";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { getDatabasePool } from "@riic/platform-server/db";
import { reconcileAgentCharges } from "../billing/agent-reconciliation.ts";
import { activeAgentPolicies } from "../billing/agent-accounting.ts";
import { gatewayFilterOptions } from "./filter-policy.ts";
import { gatewaySettings } from "./gateway-config.ts";
import { normalizeGatewayUsageCounts } from "./gateway-usage.ts";

type Usage = { t: string; route_id?: number; session?: string; provider?: string; model?: string; response_id?: string;
  in?: number; out?: number; cache_read?: number; cache_write?: number; status?: number; priced?: boolean; cost?: number; ms?: number; ttft_ms?: number };
export function gatewayUsageIdentity(row: Usage) {
  return createHash("sha256").update(JSON.stringify([row.t,row.route_id,row.provider,row.model,row.response_id,row.session])).digest("hex");
}
const pageSize = 200;
const maxPages = 20;
const optionalCount = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

function measurement(row: Usage) {
  if (!row || typeof row.session !== "string" || !row.session ||
    typeof row.provider !== "string" || !row.provider.startsWith("riic-") ||
    typeof row.model !== "string" || !row.model || typeof row.t !== "string" ||
    !Number.isFinite(Date.parse(row.t))) return;
  const counts = normalizeGatewayUsageCounts(row);
  return {
    id: gatewayUsageIdentity(row), session_id: row.session, provider: row.provider, model: row.model,
    created_at: new Date(row.t),
    // Whitelist scalar metadata. Gateway payloads may also contain private messages.
    details: {
      writeReported: row.cache_write !== undefined,
      responseId: typeof row.response_id === "string" && row.response_id ? row.response_id : null,
      routeId: optionalCount(row.route_id), status: optionalCount(row.status),
      inputTokens: counts?.inputTokens ?? null, outputTokens: counts?.outputTokens ?? null,
      cachedInputTokens: counts?.cachedInputTokens ?? null, cacheWriteTokens: counts?.cacheWriteTokens ?? null,
      durationMs: optionalCount(row.ms), firstTokenMs: optionalCount(row.ttft_ms),
      gatewayCost: row.priced === true ? optionalCount(row.cost) : null, gatewayPriced: row.priced === true,
    },
  };
}

// Repeated pages must agree on the counters used for payment. A conflict
// permanently excludes this receipt from automatic reconciliation.
const receiptFields = ["status", "inputTokens", "outputTokens", "cachedInputTokens", "cacheWriteTokens"] as const;
const receiptTuple = (alias: "stored" | "excluded") => receiptFields.map(key => `${alias}.details->'${key}'`).join(",");

async function importPage(rows: Usage[]) {
  type Measurement = NonNullable<ReturnType<typeof measurement>>;
  const records = new Map<string, Measurement & { details: { conflicting?: boolean } }>();
  for (const row of rows) {
    const item = measurement(row);
    if (!item) continue;
    const prior = records.get(item.id);
    if (!prior) records.set(item.id, item);
    else if (receiptFields.some(key => prior.details[key] !== item.details[key])) prior.details.conflicting = true;
  }
  if (!records.size) return 0;
  const result = await getDatabasePool().query(`INSERT INTO app.agent_gateway_usage AS stored
    (id,session_id,provider,model,details,created_at)
    SELECT id,session_id,provider,model,details,created_at FROM jsonb_to_recordset($1::jsonb)
      AS batch(id text,session_id text,provider text,model text,details jsonb,created_at timestamptz)
    ORDER BY id
    ON CONFLICT (id) DO UPDATE SET details=CASE
      WHEN NOT (stored.details ? 'cacheWriteTokens') THEN stored.details || excluded.details
      ELSE stored.details || '{"conflicting":true}'::jsonb END
    WHERE NOT (stored.details ? 'conflicting') AND (NOT (stored.details ? 'cacheWriteTokens')
      OR excluded.details ? 'conflicting' OR (${receiptTuple("stored")}) IS DISTINCT FROM (${receiptTuple("excluded")}))`, [JSON.stringify([...records.values()])]);
  return result.rowCount ?? 0;
}

// Match the same SHA-256(user + NUL + conversation) as agentSessionId. A
// provider may reuse response IDs across sessions, or even within one session.
// Link evidence before checking the bill. A linked record alone does not
// authorize a debit. A conflicting or ambiguous receipt stays under review.
async function reconcileMeasurements() {
  await getDatabasePool().query(`WITH candidates AS (
    SELECT g.id,g.created_at,c.id AS call_id,c.run_id,
      count(*) OVER (PARTITION BY g.id) AS matches,
      (g.details->'inputTokens' IS DISTINCT FROM to_jsonb(c.input_tokens)
        OR g.details->'outputTokens' IS DISTINCT FROM to_jsonb(c.output_tokens)
        OR g.details->'cachedInputTokens' IS DISTINCT FROM to_jsonb(c.cached_input_tokens)
        OR (c.cache_write_tokens IS NOT NULL AND g.details->'cacheWriteTokens' IS DISTINCT FROM to_jsonb(c.cache_write_tokens))
      ) AS mismatch
    FROM app.agent_gateway_usage g
    JOIN app.agent_model_call c ON c.gateway_request_id=g.details->>'responseId'
      AND c.provider=g.provider AND c.model=g.model
      AND c.status IN ('measured','missing','unknown_model_or_usage')
    JOIN app.agent_run r ON r.id=c.run_id
    WHERE g.call_id IS NULL AND g.created_at > now()-interval '8 days'
      AND g.session_id=encode(sha256(convert_to(r.user_id,'UTF8') || decode('00','hex')
        || convert_to(r.conversation_id,'UTF8')), 'hex')
  ), verified AS (
    SELECT * FROM candidates WHERE matches=1 ORDER BY created_at,id LIMIT 1000
  ), linked AS (
    UPDATE app.agent_gateway_usage g SET call_id=v.call_id FROM verified v
      WHERE g.id=v.id AND g.call_id IS NULL
      RETURNING g.id,g.call_id,v.run_id,v.mismatch
  )
  INSERT INTO app.billing_review (id,run_id,kind,evidence)
    SELECT 'gateway:' || id,run_id,'gateway_usage_mismatch',
      jsonb_build_object('gatewayUsageId',id,'callId',call_id) FROM linked WHERE mismatch
    ON CONFLICT DO NOTHING`);
}

export async function maintainAgentGateway() {
  const pool = getDatabasePool(); const policies = await activeAgentPolicies();
  const settings = gatewaySettings();
  const policyDir = process.env.AGENT_GATEWAY_POLICY_DIR;
  if (!policyDir || !path.isAbsolute(policyDir)) throw new Error("Gateway policy directory is not configured");
  const pluginPath = process.env.AGENT_GATEWAY_PLUGIN_PATH?.trim();
  if (pluginPath && !path.isAbsolute(pluginPath)) throw new Error("Gateway plugin path must be absolute");
  const target = path.join(policyDir, "plugins.json");
  const config = { plugins: [{ spec: pluginPath || "/riic-policy/word-guard.middleware.js", options: gatewayFilterOptions(policies.filter.policy) }] };
  const content = JSON.stringify(config, null, 2) + "\n";
  let previous = "";
  try { previous = await readFile(target,"utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (previous !== content) { const temp = `${target}.${randomUUID()}.tmp`; await writeFile(temp,content,{mode:0o644}); await rename(temp,target); }
  const headers = { Authorization: `Bearer ${settings.apiKey}` };
  const prior = (await pool.query("SELECT details FROM app.agent_gateway_status WHERE id='gateway'")).rows[0];
  const resume = Number(prior?.details?.nextOffset ?? 0);
  let imported = 0;
  let offset = 0;
  // Read the head on every pass and overlap the saved cursor by one page.
  for (let page = 0; page < maxPages; page++) {
    const response = await fetch(`${settings.baseURL}/magpie/usage/requests?period=7d&limit=${pageSize}&offset=${offset}`,
      { headers, signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Gateway usage unavailable (${response.status})`);
    const { rows, total } = await response.json() as { rows?: Usage[]; total?: number };
    if (!Array.isArray(rows) || rows.length > pageSize ||
        (total !== undefined && (!Number.isSafeInteger(total) || total < 0))) {
      throw new Error("Invalid gateway usage response");
    }
    imported += await importPage(rows);
    offset += rows.length;
    if (total === undefined ? rows.length < pageSize : offset >= total) {
      offset = 0;
      break;
    }
    if (!rows.length) throw new Error("Incomplete gateway usage response");
    if (page === 0 && Number.isSafeInteger(resume) && resume > offset) {
      offset = Math.max(offset, resume - pageSize);
    }
  }
  await reconcileMeasurements();
  // Finish the import before charging so a conflicting row on another page wins.
  if (!offset) await reconcileAgentCharges("receipt");
  const details = { imported, nextOffset: offset, policyWritten: true, pluginRuntimeVerified: false };
  await pool.query(`INSERT INTO app.agent_gateway_status (id,filter_version,status,details,updated_at)
    VALUES ('gateway',$1,$2,$3,now()) ON CONFLICT (id) DO UPDATE SET
    filter_version=excluded.filter_version,status=excluded.status,details=excluded.details,updated_at=now()`,
  [policies.filter.id, offset ? "catching_up" : "healthy", JSON.stringify(details)]);
  return { imported };
}
export async function recordGatewayMaintenanceFailure() {
  await getDatabasePool().query(`INSERT INTO app.agent_gateway_status (id,status,details,updated_at) VALUES ('gateway','degraded','{"reason":"maintenance_failed"}',now())
    ON CONFLICT (id) DO UPDATE SET status='degraded',details=app.agent_gateway_status.details || excluded.details,updated_at=now()`);
}
