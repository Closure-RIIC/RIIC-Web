ALTER TABLE "app"."agent_knowledge_chunk" ADD COLUMN "embedding_model" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."agent_task_run" ADD COLUMN "kind" text DEFAULT 'schedule' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."agent_task_run" ADD COLUMN "execution" jsonb;--> statement-breakpoint
ALTER TABLE "app"."agent_task_run" ADD COLUMN "lease_owner" text;--> statement-breakpoint
ALTER TABLE "app"."agent_task_run" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."agent_task_run" ADD COLUMN "started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."agent_task_run" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."agent_thread" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE INDEX "agent_task_recovery" ON "app"."agent_task_run" USING btree ("kind","state","lease_expires_at");--> statement-breakpoint
CREATE INDEX "agent_task_thread" ON "app"."agent_task_run" USING btree ("user_id","game_id","server_id","role_id","thread_id","created_at");