// Input is private. Read one verified transaction number per line from stdin,
// never from command-line arguments, and never echo the identifiers.
import console from "node:console";
import process from "node:process";
import { createInterface } from "node:readline";
import { loadEnvConfig } from "./load-env.mjs";

async function main() {
  const args = process.argv.slice(2);
  const apply = args.length === 1 && args[0] === "--apply";
  if (args.length && !apply) throw new Error("usage");
  if (process.stdin.isTTY) throw new Error("stdin");
  const trades = new Set();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const trade = line.trim();
    if (!trade) continue;
    if (!/^\d{1,64}$/.test(trade)) throw new Error("invalid_input");
    trades.add(trade);
    if (trades.size > 50) throw new Error("invalid_input");
  }
  if (trades.size === 0) throw new Error("invalid_input");
  loadEnvConfig(process.cwd());
  if (apply && !process.env.AFDIAN_RECONCILE_FULFILL_AFTER?.trim()) throw new Error("cutoff");
  const { findAfdianOrderByOutTradeNo, afdianApiConfigured } = await import("../apps/arknights/src/server/billing/afdian.ts");
  const { afdianPaymentFacts } = await import("../apps/arknights/src/server/billing/payment-facts.ts");
  const { processAfdianPayment } = await import("../apps/arknights/src/server/billing/payments.ts");
  const { getDatabasePool } = await import("@riic/platform-server/db");
  if (!afdianApiConfigured() || !process.env.DATABASE_URL) throw new Error("configuration");
  const pool = getDatabasePool();
  let index = 0;
  try {
    for (const trade of trades) {
      index++;
      try {
        const order = await findAfdianOrderByOutTradeNo(trade);
        if (!order) throw new Error("missing");
        const facts = afdianPaymentFacts(order);
        if (!apply) {
          const { rows: [row] } = await pool.query(`SELECT
            (SELECT status FROM app.billing_payment WHERE provider='afdian' AND provider_order_id=$1) AS payment,
            (SELECT status FROM app.billing_order WHERE provider='afdian' AND custom_order_id=$2) AS local_order`,
            [trade, facts.customOrderId]);
          console.log(JSON.stringify({ index, mode: "inspect", paid: facts.success, quantity: facts.quantity,
            reason: facts.problem ?? (facts.customOrderId ? null : "missing_reference"), ...row }));
        } else {
          const outcome = await processAfdianPayment(order, { source: "backfill" });
          console.log(JSON.stringify({ index, mode: "apply", accepted: outcome.accepted, idempotent: outcome.idempotent, reason: outcome.reason }));
        }
      } catch {
        console.error(JSON.stringify({ index, event: "backfill_lookup_or_processing_failed" }));
        process.exitCode = 1;
      }
    }
  } finally {
    await pool.end();
  }
}
main().catch(error => {
  const known = ["usage", "stdin", "invalid_input", "cutoff", "configuration"];
  console.error(JSON.stringify({ event: "backfill_failed", reason: known.includes(error.message) ? error.message : "startup" }));
  process.exitCode = 1;
});
