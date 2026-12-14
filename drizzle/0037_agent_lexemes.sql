DROP INDEX "app"."agent_knowledge_terms";--> statement-breakpoint
ALTER TABLE "app"."agent_knowledge_chunk" ADD COLUMN "lexemes" "tsvector" GENERATED ALWAYS AS (to_tsvector('simple', "terms")) STORED;--> statement-breakpoint
CREATE INDEX "agent_knowledge_lexemes" ON "app"."agent_knowledge_chunk" USING gin ("lexemes");