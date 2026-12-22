CREATE TABLE "app"."billing_checkout_request" (
	"user_id" text NOT NULL,
	"key" text NOT NULL,
	"order_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."billing_monthly_grant" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"order_id" text NOT NULL,
	"position" integer NOT NULL,
	"points" integer NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"activated_at" timestamp with time zone,
	CONSTRAINT "billing_monthly_grant_valid" CHECK (points > 0 AND position > 0 AND expires_at > starts_at)
);
--> statement-breakpoint
CREATE TABLE "app"."billing_refund_registration" (
	"order_id" text PRIMARY KEY NOT NULL,
	"actor_id" text,
	"reason" text NOT NULL,
	"amount_fen" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."billing_order" ADD COLUMN "product_kind" text;--> statement-breakpoint
ALTER TABLE "app"."billing_order" ADD COLUMN "duration_days" integer;--> statement-breakpoint
ALTER TABLE "app"."billing_order" ADD COLUMN "unit_amount_fen" integer;--> statement-breakpoint
ALTER TABLE "app"."billing_order" ADD COLUMN "unit_points" integer;--> statement-breakpoint
ALTER TABLE "app"."billing_order" ADD COLUMN "quantity" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."billing_order" ADD COLUMN "provider_product_id" text;--> statement-breakpoint
ALTER TABLE "app"."billing_order" ADD COLUMN "checkout_mode" text;--> statement-breakpoint
ALTER TABLE "app"."billing_order" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."billing_order" ADD COLUMN "last_query_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."billing_payment" ADD COLUMN "provider_state" text;--> statement-breakpoint
ALTER TABLE "app"."billing_payment" ADD COLUMN "first_source" text;--> statement-breakpoint
ALTER TABLE "app"."billing_payment" ADD COLUMN "quantity" integer;--> statement-breakpoint
ALTER TABLE "app"."billing_checkout_request" ADD CONSTRAINT "billing_checkout_request_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."billing_checkout_request" ADD CONSTRAINT "billing_checkout_request_order_id_billing_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "app"."billing_order"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."billing_monthly_grant" ADD CONSTRAINT "billing_monthly_grant_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."billing_monthly_grant" ADD CONSTRAINT "billing_monthly_grant_order_id_billing_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "app"."billing_order"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."billing_refund_registration" ADD CONSTRAINT "billing_refund_registration_order_id_billing_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "app"."billing_order"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."billing_refund_registration" ADD CONSTRAINT "billing_refund_registration_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "billing_checkout_request_uidx" ON "app"."billing_checkout_request" USING btree ("user_id","key");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_monthly_grant_order_position" ON "app"."billing_monthly_grant" USING btree ("order_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_monthly_grant_schedule" ON "app"."billing_monthly_grant" USING btree ("user_id","starts_at");--> statement-breakpoint
CREATE INDEX "billing_monthly_grant_due" ON "app"."billing_monthly_grant" USING btree ("starts_at") WHERE activated_at IS NULL;--> statement-breakpoint
CREATE INDEX "billing_ledger_provider_trade_idx" ON "app"."billing_ledger" USING btree ((metadata->>'providerOrderId')) WHERE points_delta > 0;--> statement-breakpoint
CREATE INDEX "billing_ledger_afdian_reference_idx" ON "app"."billing_ledger" USING btree ("reference_id") WHERE points_delta > 0 AND reference_type='afdian_order';--> statement-breakpoint
CREATE INDEX "billing_order_pending_query_idx" ON "app"."billing_order" USING btree ("provider","last_query_at") WHERE status='pending';--> statement-breakpoint
CREATE INDEX "billing_payment_custom_order_idx" ON "app"."billing_payment" USING btree ("provider","custom_order_id");--> statement-breakpoint
CREATE INDEX "billing_wallet_monthly_expiry_idx" ON "app"."billing_wallet" USING btree ("monthly_expires_at") WHERE monthly_expires_at IS NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."billing_order" ADD CONSTRAINT "billing_order_quantity_range" CHECK (quantity BETWEEN 1 AND 24);