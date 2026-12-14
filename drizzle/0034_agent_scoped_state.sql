CREATE TABLE "app"."agent_message" (
	"user_id" text NOT NULL,
	"game_id" text NOT NULL,
	"server_id" text NOT NULL,
	"role_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"thread_id" text NOT NULL,
	"position" integer NOT NULL,
	"payload" jsonb NOT NULL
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
	"checkpoint" jsonb NOT NULL,
	"result" jsonb,
	CONSTRAINT "agent_task_state" CHECK ("app"."agent_task_run"."state" in ('pending','running','completed','cancelled','failed'))
);
--> statement-breakpoint
CREATE TABLE "app"."agent_thread" (
	"user_id" text NOT NULL,
	"game_id" text NOT NULL,
	"server_id" text NOT NULL,
	"role_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"thread_id" text NOT NULL,
	"revision" bigint NOT NULL,
	"metadata" jsonb NOT NULL,
	"summary" text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."agent_user_memory" (
	"user_id" text NOT NULL,
	"game_id" text NOT NULL,
	"server_id" text NOT NULL,
	"role_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"key" text NOT NULL,
	"value" jsonb,
	"revision" integer DEFAULT 1 NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "app"."agent_message" ADD CONSTRAINT "agent_message_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."agent_task_run" ADD CONSTRAINT "agent_task_run_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."agent_thread" ADD CONSTRAINT "agent_thread_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."agent_user_memory" ADD CONSTRAINT "agent_user_memory_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_message_position" ON "app"."agent_message" USING btree ("user_id","game_id","server_id","role_id","thread_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_task_identity" ON "app"."agent_task_run" USING btree ("user_id","game_id","server_id","role_id","task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_thread_identity" ON "app"."agent_thread" USING btree ("user_id","game_id","server_id","role_id","thread_id");--> statement-breakpoint
CREATE INDEX "agent_thread_recent" ON "app"."agent_thread" USING btree ("user_id","game_id","server_id","role_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_memory_identity" ON "app"."agent_user_memory" USING btree ("user_id","game_id","server_id","role_id","key");