CREATE TABLE "app"."agent_knowledge_chunk" (
	"user_id" text NOT NULL,
	"game_id" text NOT NULL,
	"server_id" text NOT NULL,
	"role_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"policy_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"path" text NOT NULL,
	"heading" text NOT NULL,
	"body" text NOT NULL,
	"parent" text NOT NULL,
	"terms" text NOT NULL,
	"embedding" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."agent_knowledge_chunk" ADD CONSTRAINT "agent_knowledge_chunk_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."agent_knowledge_chunk" ADD CONSTRAINT "agent_knowledge_chunk_policy_id_agent_policy_version_id_fk" FOREIGN KEY ("policy_id") REFERENCES "app"."agent_policy_version"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_knowledge_scope" ON "app"."agent_knowledge_chunk" USING btree ("user_id","game_id","server_id","role_id","policy_id","ordinal");--> statement-breakpoint
CREATE INDEX "agent_knowledge_terms" ON "app"."agent_knowledge_chunk" USING gin (to_tsvector('simple', "terms"));