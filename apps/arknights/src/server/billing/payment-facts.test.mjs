import assert from "node:assert/strict";
import test from "node:test";
import { afdianCheckoutUrl } from "./config.ts";
import { afdianPaymentFacts, exactFen, validQuantity } from "./payment-facts.ts";

const reference = "riic-0123456789abcdef01234567";
const trade = {
  out_trade_no: "202612182138371083454010626", status: 2, product_type: 1,
  sku_detail: [{ sku_id: "monthly", count: 12 }], total_amount: "238.80", show_amount: "238.80",
  plan_id: "monthly", month: 1, discount: "0.00", custom_order_id: reference,
};

test("Exact integer fen reject fractional fen and invalid quantities", () => {
  assert.equal(exactFen("238.80"), 23880);
  assert.equal(exactFen(19.9), 1990);
  for (const value of ["1.001", "1e2", null, "", true, "12 ", 21474836.48, -1]) assert.equal(exactFen(value), null);
  for (const value of [0, 0.5, 25, "2", true]) assert.equal(validQuantity(value), false);
  assert.ok(validQuantity(24));
});

test("Afdian SKU quantity and unambiguous reference are mandatory", () => {
  assert.equal(afdianPaymentFacts(trade).quantity, 12);
  assert.equal(afdianPaymentFacts({ ...trade, product_type: 0, month: 3, sku_detail: [] }).quantity, 3);
  const remark = "请核对 " + reference + "，谢谢";
  assert.equal(afdianPaymentFacts({ ...trade, custom_order_id: "", remark }).customOrderId, reference);
  assert.equal(afdianPaymentFacts({ ...trade, remark: "riic-111111111111111111111111" }).problem, "reference_conflict");
  for (const sku_detail of [undefined, [], [null], [{ count: 0 }], [{ count: 1 }, { count: 11 }]]) {
    assert.equal(afdianPaymentFacts({ ...trade, sku_detail }).problem, "invalid_quantity");
  }
  for (const extra of [{ redeem_id: "used" }, { discount: "1" }, { show_amount: "239" }]) {
    assert.equal(afdianPaymentFacts({ ...trade, ...extra }).problem, "discount_or_redemption");
  }
});

test("Afdian checkout rejects untrusted hosts and duplicate plan aliases", () => {
  const direct = "https://afdian.com/order/create?product_type=1&plan_id=abc";
  const env = { AFDIAN_PAYMENT_URL_POINTS_5: direct };
  assert.equal(afdianCheckoutUrl("points_5", env), direct);
  assert.equal(afdianCheckoutUrl("points_5", { ...env, AFDIAN_PAYMENT_URL_POINTS_10: "https://www.afdian.net/item/abc" }), null);
  assert.equal(afdianCheckoutUrl("points_5", { AFDIAN_PAYMENT_URL_POINTS_5: "https://example.test/item/abc" }), null);
});
