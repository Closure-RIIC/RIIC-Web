CREATE TABLE "app"."agent_task_run" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"gateway" boolean NOT NULL,
	"model_id" text NOT NULL,
	"plan_artifact_ids" jsonb NOT NULL,
	"action_id" text NOT NULL,
	"status" text NOT NULL,
	"decisions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_task_run_status" CHECK ("app"."agent_task_run"."status" in ('suspended','running','completed','failed','cancelled'))
);
--> statement-breakpoint
ALTER TABLE "app"."agent_task_run" ADD CONSTRAINT "agent_task_run_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_task_expiry" ON "app"."agent_task_run" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "agent_task_owner" ON "app"."agent_task_run" USING btree ("user_id","conversation_id");