import "@tanstack/react-start/server-only";
import { getDatabasePool } from "@riic/platform-server/db";
import { afdianApiConfigured, afdianFulfillmentCutoff, afdianRequested, queryAfdianOrders, type AfdianOrder } from "./afdian.ts";
import { BillingError } from "./billing-error.ts";
import { alipayMerchant, queryAlipayTrade } from "./alipay.ts";
import { processAfdianPayment, processAlipayPayment } from "./payments.ts";

function orderTime(order: AfdianOrder): number | null {
  const created = String(order.create_time ?? "");
  if (/^\d{10}$/.test(created)) return Number(created) * 1000;
  if (/^\d{13}$/.test(created)) return Number(created);
  if (/^\d{4}-\d\d-\d\dT/.test(created) && /(?:Z|[+-]\d\d:\d\d)$/.test(created) && Number.isFinite(Date.parse(created))) {
    return Date.parse(created);
  }
  // Legacy API pages lack creation timestamps. Use only strictly valid Beijing date prefixes.
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\d+$/.exec(order.out_trade_no ?? "");
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
  const date = new Date(iso + "Z");
  return Number.isFinite(+date) && date.toISOString().startsWith(iso) ? +date - 8 * 3600_000 : null;
}

async function scanPage(page: number) {
  const data = await queryAfdianOrders({ page });
  if (!Array.isArray(data?.list) || typeof data.total_page !== "number" || !Number.isSafeInteger(data.total_page)
    || data.total_page < 0 || (!data.list.length && page < data.total_page)) throw new Error("Invalid reconciliation page.");
  const trades = data.list.map(item => item.out_trade_no);
  const settled = await getDatabasePool().query<{ provider_order_id: string }>(`
    SELECT provider_order_id FROM app.billing_payment WHERE provider='afdian'
      AND provider_order_id=ANY($1::text[]) AND status IN ('fulfilled','closed','review')`, [trades]);
  const skip = new Set(settled.rows.map(row => row.provider_order_id));
  let processed = 0;
  let failures = 0;
  for (const order of data.list) {
    if (skip.has(order.out_trade_no ?? "")) continue;
    try {
      await processAfdianPayment(order, { source: "reconciliation" });
      processed++;
    } catch (error) {
      failures++;
      console.error(JSON.stringify({ event: "afdian_order_failed", page, type: error instanceof Error ? error.name : "unknown" }));
    }
  }
  if (failures) throw new Error("Unprocessed Afdian transactions");
  const newest = data.list.reduce((max, order) => Math.max(max, orderTime(order) ?? Infinity), 0);
  return { checked: data.list.length, processed, newest, last: page >= data.total_page };
}

/** Claim both lanes in one statement. No database connection is held during a network call.
 * The window's updated_at advances only after a complete sweep. A long interruption restarts
 * from page one, overlapping the last successful boundary rather than dropping old payments. */
export async function reconcileAfdianPayments() {
  if (!afdianApiConfigured()) {
    if (afdianRequested()) throw new Error("Incomplete Afdian credentials");
    return { checked: 0 };
  }
  afdianFulfillmentCutoff(); // Reject invalid configuration before moving either scan cursor.
  const pool = getDatabasePool();
  await pool.query(`INSERT INTO app.billing_reconciliation(provider,updated_at)
    SELECT lane,coalesce((SELECT updated_at FROM app.billing_reconciliation WHERE provider='afdian'),now())
    FROM (VALUES ('afdian:recent'),('afdian:window')) AS lanes(lane) ON CONFLICT DO NOTHING`);
  const { rows } = await pool.query<{ provider: string; next_page: number; lease: string; floor: Date }>(`
    UPDATE app.billing_reconciliation SET
      next_page=CASE WHEN next_run_at < now()-interval '1 hour' THEN 1 ELSE next_page END,
      next_run_at=now()+interval '60 seconds'
    WHERE provider IN ('afdian:recent','afdian:window') AND next_run_at<=now()
    RETURNING provider,next_page,next_run_at::text AS lease,
      least(now()-interval '7 days 6 hours',updated_at-interval '1 hour') AS floor`);
  let checked = 0;
  let processed = 0;
  let failed = false;
  const pages = new Map<number, ReturnType<typeof scanPage>>();
  for (const cursor of rows.sort((a, b) => a.provider.localeCompare(b.provider))) {
    const recent = cursor.provider === "afdian:recent";
    const page = recent ? 1 : cursor.next_page;
    try {
      const cached = pages.get(page);
      const task = cached ?? scanPage(page);
      pages.set(page, task);
      const result = await task;
      if (!cached) { checked += result.checked; processed += result.processed; }
      const complete = recent || result.last || result.newest < +cursor.floor;
      const delay = recent ? 30 : complete ? 3600 : 60;
      // A slow or interrupted worker cannot move the cursor after a new lease is issued.
      await pool.query(`UPDATE app.billing_reconciliation SET next_page=$2,next_run_at=now()+$3*interval '1 second',
        updated_at=CASE WHEN $4 THEN now() ELSE updated_at END
        WHERE provider=$1 AND next_run_at=$5::timestamptz`, [cursor.provider, complete ? 1 : page + 1, delay, complete, cursor.lease]);
    } catch (error) {
      failed = true;
      console.error(JSON.stringify({ event: "afdian_page_failed", lane: cursor.provider, page,
        type: error instanceof Error ? error.name : "unknown" }));
    }
  }
  if (failed) throw new Error("Afdian scan incomplete");
  return { checked, processed };
}

type Pending = { id: string; custom_order_id: string; expired: boolean; provider_product_id: string };
async function checkAlipay(order: Pending, source: "return" | "reconciliation") {
  const merchant = alipayMerchant();
  if (!merchant || merchant.binding !== order.provider_product_id) throw new BillingError("checkout_unavailable", "支付宝商户配置不可用。");
  const result = await queryAlipayTrade(merchant, order.custom_order_id, order.expired);
  if (result.payment) await processAlipayPayment(result.payment, source);
  if (result.closed) {
    await getDatabasePool().query("UPDATE app.billing_order SET status='expired',updated_at=now() WHERE id=$1 AND provider='alipay' AND status='pending'", [order.id]);
  }
}

export async function refreshAlipayOrder(userId: string, orderId: string) {
  const { rows } = await getDatabasePool().query<Pending>(`UPDATE app.billing_order SET last_query_at=now()
    WHERE id=$1 AND user_id=$2 AND provider='alipay' AND status='pending'
    AND (last_query_at IS NULL OR last_query_at < now()-interval '10 seconds')
    RETURNING id,custom_order_id,expires_at<=now() AS expired,provider_product_id`, [orderId, userId]);
  if (rows.length) await checkAlipay(rows[0], "return");
}

export async function reconcileAlipayPayments() {
  const merchant = alipayMerchant();
  if (!merchant) return { checked: 0 };
  // Do not send another app's references to this merchant or let stale bindings starve its queue.
  const mismatched = await getDatabasePool().query<{ count: number }>(`SELECT count(*)::int AS count
    FROM app.billing_order WHERE provider='alipay' AND status='pending' AND provider_product_id IS DISTINCT FROM $1`,
    [merchant.binding]);
  if (mismatched.rows[0].count) {
    console.error(JSON.stringify({ event: "alipay_merchant_mismatch", count: mismatched.rows[0].count }));
  }
  const { rows } = await getDatabasePool().query<Pending>(`WITH due AS (
      SELECT id FROM app.billing_order WHERE provider='alipay' AND status='pending' AND provider_product_id=$1
        AND (last_query_at IS NULL OR last_query_at < now()-interval '30 seconds')
      ORDER BY last_query_at NULLS FIRST,created_at LIMIT 20 FOR UPDATE SKIP LOCKED)
    UPDATE app.billing_order SET last_query_at=now() WHERE id IN (SELECT id FROM due)
    RETURNING id,custom_order_id,expires_at<=now() AS expired,provider_product_id`, [merchant.binding]);
  let failed = 0;
  for (let i = 0; i < rows.length; i += 4) {
    const results = await Promise.allSettled(rows.slice(i, i + 4).map(order => checkAlipay(order, "reconciliation")));
    failed += results.filter(result => result.status === "rejected").length;
  }
  if (failed) throw new Error("Unconfirmed Alipay orders");
  return { checked: rows.length, mismatched: mismatched.rows[0].count };
}

export async function expirePendingAfdianOrders() {
  const result = await getDatabasePool().query(`UPDATE app.billing_order SET status='expired',updated_at=now()
    WHERE id IN (SELECT id FROM app.billing_order WHERE provider='afdian' AND status='pending'
      AND coalesce(expires_at,created_at + interval '72 hours') <= now() LIMIT 500 FOR UPDATE SKIP LOCKED)`);
  return result.rowCount ?? 0;
}
