ALTER TABLE "app"."plan_task" ADD COLUMN "lease_owner" text;--> statement-breakpoint
ALTER TABLE "app"."plan_task" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."plan_task" ADD COLUMN "heartbeat_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "plan_task_running_lease_idx" ON "app"."plan_task" USING btree ("status","lease_expires_at");