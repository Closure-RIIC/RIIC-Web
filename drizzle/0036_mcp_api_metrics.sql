CREATE TABLE IF NOT EXISTS "app"."mcp_api_metrics" (
	"bucket_minute" timestamp with time zone NOT NULL,
	"api_name" text NOT NULL,
	"peak_concurrent" integer DEFAULT 0 NOT NULL,
	"request_count" integer DEFAULT 0 NOT NULL,
	"rejected_count" integer DEFAULT 0 NOT NULL,
	"error_count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_api_metrics_pk" PRIMARY KEY ("bucket_minute", "api_name")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_api_metrics_api_bucket_idx" ON "app"."mcp_api_metrics" USING btree ("api_name","bucket_minute");
