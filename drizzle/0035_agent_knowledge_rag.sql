CREATE TABLE "app"."agent_knowledge_chunk" (
	"game_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"policy_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"path" text NOT NULL,
	"heading" text NOT NULL,
	"body" text NOT NULL,
	"parent" text NOT NULL,
	"terms" text NOT NULL,
	"lexemes" "tsvector" GENERATED ALWAYS AS (to_tsvector('simple', "terms")) STORED,
	"embedding" text NOT NULL,
	"embedding_model" text DEFAULT 'legacy' NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."agent_knowledge_chunk" ADD CONSTRAINT "agent_knowledge_chunk_policy_id_agent_policy_version_id_fk" FOREIGN KEY ("policy_id") REFERENCES "app"."agent_policy_version"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_knowledge_version" ON "app"."agent_knowledge_chunk" USING btree ("game_id","policy_id","ordinal");--> statement-breakpoint
CREATE INDEX "agent_knowledge_lexemes" ON "app"."agent_knowledge_chunk" USING gin ("lexemes");