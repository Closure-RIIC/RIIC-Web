CREATE TABLE "app"."skland_binding_transfer" (
	"id" text PRIMARY KEY NOT NULL,
	"binding_key" text NOT NULL,
	"from_user_id" text NOT NULL,
	"to_user_id" text NOT NULL,
	"auth_method" text NOT NULL,
	"app_surface" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skland_binding_transfer_not_self" CHECK ("app"."skland_binding_transfer"."from_user_id" <> "app"."skland_binding_transfer"."to_user_id"),
	CONSTRAINT "skland_binding_transfer_auth_method_check" CHECK ("app"."skland_binding_transfer"."auth_method" in ('qr','credential')),
	CONSTRAINT "skland_binding_transfer_app_surface_check" CHECK ("app"."skland_binding_transfer"."app_surface" in ('arknights','endfield'))
);
--> statement-breakpoint
CREATE INDEX "skland_binding_transfer_binding_created_idx" ON "app"."skland_binding_transfer" USING btree ("binding_key","created_at");--> statement-breakpoint
CREATE INDEX "skland_binding_transfer_to_user_created_idx" ON "app"."skland_binding_transfer" USING btree ("to_user_id","created_at");--> statement-breakpoint
CREATE INDEX "skland_binding_transfer_from_user_created_idx" ON "app"."skland_binding_transfer" USING btree ("from_user_id","created_at");--> statement-breakpoint
INSERT INTO "app"."referral_identity" ("binding_key", "first_user_id", "first_seen_at") SELECT "binding_key", "user_id", "created_at" FROM "public"."skland_binding" ON CONFLICT ("binding_key") DO NOTHING;
