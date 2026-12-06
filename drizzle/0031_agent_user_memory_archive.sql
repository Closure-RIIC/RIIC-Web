CREATE TABLE "app"."agent_user_memory_archive" (
	"user_id" text NOT NULL,
	"fact_id" text NOT NULL,
	"fact" jsonb NOT NULL,
	"archived_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_user_memory_archive_user_id_fact_id_pk" PRIMARY KEY("user_id","fact_id")
);
--> statement-breakpoint
ALTER TABLE "app"."agent_user_memory_archive" ADD CONSTRAINT "agent_user_memory_archive_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;