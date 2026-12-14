ALTER TABLE "app"."agent_policy_version" DROP CONSTRAINT "agent_policy_kind";--> statement-breakpoint
ALTER TABLE "app"."agent_model_call" ADD COLUMN "cache_write_tokens" integer;--> statement-breakpoint
ALTER TABLE "app"."agent_run" ADD COLUMN "model_selection" jsonb;--> statement-breakpoint
ALTER TABLE "app"."agent_usage" ADD COLUMN "cache_write_tokens" integer;--> statement-breakpoint
ALTER TABLE "app"."agent_policy_version" ADD CONSTRAINT "agent_policy_kind" CHECK ("app"."agent_policy_version"."kind" in ('rates','filter','resources','models','model-settings'));