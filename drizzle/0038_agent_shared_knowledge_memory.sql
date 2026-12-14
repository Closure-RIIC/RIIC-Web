ALTER TABLE "app"."agent_knowledge_chunk" DROP CONSTRAINT "agent_knowledge_chunk_user_id_user_id_fk";
--> statement-breakpoint
DROP INDEX "app"."agent_knowledge_scope";--> statement-breakpoint
-- Only immutable published articles were copied to role scopes. Prefer the
-- publisher's snapshot, otherwise keep one surviving copy for each ordinal.
WITH ranked AS (
  SELECT c.ctid AS rid, row_number() OVER (
    PARTITION BY c.game_id, c.policy_id, c.ordinal
    ORDER BY (c.server_id='published' AND c.role_id=c.policy_id AND c.user_id IS NOT DISTINCT FROM p.author_id) DESC,
      (c.embedding_model <> 'legacy') DESC, c.updated_at DESC, c.user_id, c.server_id, c.role_id
  ) AS position
  FROM app.agent_knowledge_chunk c JOIN app.agent_policy_version p ON p.id=c.policy_id
)
DELETE FROM app.agent_knowledge_chunk c USING ranked WHERE c.ctid=ranked.rid AND ranked.position>1;--> statement-breakpoint
ALTER TABLE "app"."agent_user_memory" ADD COLUMN "source" text DEFAULT 'explicit' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."agent_user_memory" ADD COLUMN "confidence" numeric(3, 2) DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."agent_user_memory" ADD COLUMN "source_thread_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_knowledge_version" ON "app"."agent_knowledge_chunk" USING btree ("game_id","policy_id","ordinal");--> statement-breakpoint
ALTER TABLE "app"."agent_knowledge_chunk" DROP COLUMN "user_id";--> statement-breakpoint
ALTER TABLE "app"."agent_knowledge_chunk" DROP COLUMN "server_id";--> statement-breakpoint
ALTER TABLE "app"."agent_knowledge_chunk" DROP COLUMN "role_id";--> statement-breakpoint
ALTER TABLE "app"."agent_user_memory" ADD CONSTRAINT "agent_memory_source" CHECK ("app"."agent_user_memory"."source" in ('explicit','inferred'));--> statement-breakpoint
ALTER TABLE "app"."agent_user_memory" ADD CONSTRAINT "agent_memory_confidence" CHECK ("app"."agent_user_memory"."confidence" between 0 and 1);
