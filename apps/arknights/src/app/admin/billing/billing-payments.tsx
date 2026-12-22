"use client";
import { useLocale } from "use-intl";
import { createLocalizer } from "@riic/arknights-domain/i18n/localize";
import { Button } from "@/components/ui/button";
import type AdminMessages from "../../../../messages/zh-CN/Admin_billing_console.json";
import type LabelMessages from "../../../../messages/zh-CN/AdminBillingLabels.json";

const admin = createLocalizer<typeof AdminMessages>("Admin_billing_console");
const labels = createLocalizer<typeof LabelMessages>("AdminBillingLabels");

type Row = Record<string, unknown>;
export type PaymentAction = {
  kind: "recover" | "register-refund" | "review";
  row: Row;
  reason: string;
  targetUserId: string;
  reference: string;
};

const reasons: Record<string, keyof typeof AdminMessages> = {
  amount_mismatch: "amountMismatch", invalid_amount: "invalidAmount",
  duplicate_trade_for_order: "duplicatePayment", invalid_quantity: "invalidQuantity",
  reference_conflict: "referenceConflict", missing_reference: "missingReference",
  discount_or_redemption: "discountOrRedemption", plan_mismatch: "planMismatch",
  provider_facts_conflict: "paymentConflict", channel_mismatch: "channelMismatch",
  historical_payment_requires_review: "historicalPayment", scan_only_requires_webhook: "awaitingWebhook", order_not_found: "orderNotFound",
  order_not_payable: "orderUnavailable", unknown_product: "unknownProduct",
  local_order_conflict: "orderConflict",
};
const productNames: Record<string, keyof typeof AdminMessages> = {
  points_1_test: "testSponsor", points_5: "smallSponsor", points_10: "siteSponsor", monthly_19_9: "monthlySponsor",
};
const states: Record<string, keyof typeof AdminMessages> = {
  pending: "unpaid", review: "reviewOpen", paid: "paid", cancelled: "cancelled", expired: "expired", refunded: "refunded",
};

export function BillingPayments({ rows, queue, onDetails, onAction }: {
  rows: Row[];
  queue: boolean;
  onDetails: (row: Row) => void;
  onAction: (action: PaymentAction) => void;
}) {
  const locale = useLocale();
  const time = (value: unknown) => new Date(String(value)).toLocaleString(locale, {
    dateStyle: "short", timeStyle: "short", hour12: false, timeZone: "Asia/Shanghai",
  });
  const state = (row: Row) => {
    if (queue) return admin.text(locale, row.status === "open" ? "reviewOpen" : "reviewResolved");
    const key = states[String(row.status)];
    return key ? admin.text(locale, key) : String(row.status);
  };
  return <ul className="divide-y rounded-xl border bg-card text-sm">
    {rows.map(row => {
      const reason = reasons[String(row.reason)];
      const product = productNames[String(row.product_id)];
      const provider = row.provider === "alipay" ? admin.text(locale, "alipay") : row.provider === "afdian" ? admin.text(locale, "afdian") : "—";
      const open = queue && row.status === "open";
      const reference = String(row.custom_order_id ?? "");
      const action = (kind: PaymentAction["kind"]) => onAction({ kind, row, reason: "", reference, targetUserId: "" });
      return <li key={String(row.id)} className="grid min-w-0 gap-3 p-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.55fr)] xl:grid-cols-[minmax(0,1fr)_minmax(0,1.7fr)_auto] xl:items-center">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <strong className="tabular-nums"><span className="sr-only">{labels.text(locale, "amount_fen")} </span>{row.amount_fen == null ? "—" : "¥" + (Number(row.amount_fen) / 100).toFixed(2)}</strong>
            <span>{provider}</span>
            <span className={open ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"}>{state(row)}</span>
          </div>
          {queue && <p className="break-all font-medium" title={String(row.reason ?? "")}>
            {reason ? admin.text(locale, reason) : String(row.reason ?? admin.text(locale, "unknown"))}
          </p>}
          {row.product_id != null && <p className="text-xs"><span className="sr-only">{labels.text(locale, "product_id")} </span>{product ? admin.text(locale, product) : String(row.product_id)}
            {row.quantity != null && <><span className="sr-only"> {labels.text(locale, "quantity")} </span> × {String(row.quantity)}</>}</p>}
          <p className="text-xs text-muted-foreground">{time(row.created_at)}</p>
        </div>
        <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs leading-5">
          <dt className="text-muted-foreground">{labels.text(locale, "provider_order_id")}</dt>
          <dd className="select-all break-all font-mono">{String(row.provider_order_id ?? "—")}</dd>
          <dt className="text-muted-foreground">{labels.text(locale, "custom_order_id")}</dt>
          <dd className="select-all break-all font-mono">{reference || "—"}</dd>
          <dt className="text-muted-foreground">{labels.text(locale, queue ? "reference_email_hint" : "email")}</dt>
          <dd className="select-all break-all">{String((queue ? row.reference_email_hint : row.email) ?? "—")}</dd>
          {queue && row.reference_user_id != null && <>
            <dt className="text-muted-foreground">{labels.text(locale, "reference_user_id")}</dt>
            <dd className="select-all break-all font-mono">{String(row.reference_user_id)}</dd>
          </>}
          {queue && row.history_user_hint != null && <>
            <dt className="max-w-32 text-muted-foreground">{labels.text(locale, "history_user_hint")}</dt>
            <dd className="select-all break-all font-mono">{String(row.history_user_hint)}</dd>
          </>}
          {!queue && row.refund_registered_at != null && <>
            <dt className="text-muted-foreground">{labels.text(locale, "refund_registered_at")}</dt>
            <dd>{time(row.refund_registered_at)}</dd>
          </>}
        </dl>
        <div className="flex flex-wrap items-center gap-1 md:col-span-2 xl:col-auto xl:max-w-64 xl:justify-end">
          <Button size="sm" variant="ghost" onClick={() => onDetails(row)}>{admin.text(locale, "details")}</Button>
          {open && row.payment_id != null && <>
            {row.id === "payment:" + row.payment_id && <Button size="sm" variant="outline" onClick={() => action("recover")}>
              {admin.text(locale, "recoverPayment")}
            </Button>}
            <Button size="sm" variant="ghost" onClick={() => action("review")}>{admin.text(locale, "closePayment")}</Button>
          </>}
          {!queue && row.can_register_refund === true && <Button size="sm" variant="outline" onClick={() => action("register-refund")}>
            {admin.text(locale, "registerRefund")}
          </Button>}
        </div>
      </li>;
    })}
  </ul>;
}
