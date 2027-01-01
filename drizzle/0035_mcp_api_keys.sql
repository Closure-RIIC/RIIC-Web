CREATE TABLE IF NOT EXISTS "app"."mcp_api_key" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"key_prefix" text NOT NULL,
	"key_hash" text NOT NULL,
	"scopes" jsonb DEFAULT '["tools:invoke"]'::jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_used_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_api_key_status_check" CHECK ("status" IN ('active', 'revoked'))
);
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "app"."mcp_api_key" ADD CONSTRAINT "mcp_api_key_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mcp_api_key_hash_uidx" ON "app"."mcp_api_key" USING btree ("key_hash");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_api_key_user_created_idx" ON "app"."mcp_api_key" USING btree ("user_id","created_at");
