type BillingCode = "invalid_product" | "insufficient_points" | "order_not_payable" | "invalid_cdk" | "checkout_unavailable";

export class BillingError extends Error {
  readonly code: BillingCode;
  constructor(code: BillingCode, message: string) {
    super(message);
    this.code = code;
    this.name = "BillingError";
  }
}
