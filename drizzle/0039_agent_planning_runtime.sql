CREATE TABLE "app"."agent_planning_session" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"game_id" text NOT NULL,
	"server_id" text NOT NULL,
	"role_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"thread_id" text NOT NULL,
	"budget_points" numeric(15, 4) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."agent_task_run" (
	"user_id" text NOT NULL,
	"game_id" text NOT NULL,
	"server_id" text NOT NULL,
	"role_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"task_id" text NOT NULL,
	"thread_id" text NOT NULL,
	"state" text NOT NULL,
	"kind" text DEFAULT 'schedule' NOT NULL,
	"checkpoint" jsonb NOT NULL,
	"execution" jsonb,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"result" jsonb,
	CONSTRAINT "agent_task_state" CHECK ("app"."agent_task_run"."state" in ('pending','running','completed','cancelled','failed'))
);
--> statement-breakpoint
ALTER TABLE "app"."agent_run" ADD COLUMN "planning_session_id" text;--> statement-breakpoint
ALTER TABLE "app"."agent_planning_session" ADD CONSTRAINT "agent_planning_session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."agent_task_run" ADD CONSTRAINT "agent_task_run_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_planning_expiry" ON "app"."agent_planning_session" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "agent_planning_owner" ON "app"."agent_planning_session" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_task_identity" ON "app"."agent_task_run" USING btree ("user_id","game_id","server_id","role_id","task_id");--> statement-breakpoint
CREATE INDEX "agent_task_recovery" ON "app"."agent_task_run" USING btree ("kind","state","lease_expires_at");--> statement-breakpoint
CREATE INDEX "agent_task_thread" ON "app"."agent_task_run" USING btree ("user_id","game_id","server_id","role_id","thread_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_run_planning_session" ON "app"."agent_run" USING btree ("planning_session_id") WHERE "app"."agent_run"."planning_session_id" is not null;--> statement-breakpoint
-- @langchain/langgraph-checkpoint-postgres 1.2.0, schema revisions 0-5.
-- Runtime has DML only. A revoked session must reject late graph writes.
CREATE TABLE app.checkpoint_migrations (v integer PRIMARY KEY);
--> statement-breakpoint
INSERT INTO app.checkpoint_migrations(v) VALUES (0),(1),(2),(3),(4),(5);
--> statement-breakpoint
CREATE TABLE app.checkpoints (
  thread_id text NOT NULL REFERENCES app.agent_planning_session(id) ON DELETE CASCADE,
  checkpoint_ns text NOT NULL DEFAULT '',
  checkpoint_id text NOT NULL,
  parent_checkpoint_id text,
  type text,
  checkpoint jsonb NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
);
--> statement-breakpoint
CREATE TABLE app.checkpoint_blobs (
  thread_id text NOT NULL REFERENCES app.agent_planning_session(id) ON DELETE CASCADE,
  checkpoint_ns text NOT NULL DEFAULT '',
  channel text NOT NULL, version text NOT NULL, type text NOT NULL, blob bytea,
  PRIMARY KEY (thread_id, checkpoint_ns, channel, version)
);
--> statement-breakpoint
CREATE TABLE app.checkpoint_writes (
  thread_id text NOT NULL REFERENCES app.agent_planning_session(id) ON DELETE CASCADE,
  checkpoint_ns text NOT NULL DEFAULT '', checkpoint_id text NOT NULL,
  task_id text NOT NULL, idx integer NOT NULL, channel text NOT NULL, type text,
  blob bytea NOT NULL, task_path text NOT NULL DEFAULT '',
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
);