ALTER TABLE "app"."gacha_archive" ADD COLUMN "storage_version" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."gacha_archive" ADD COLUMN "records_encoding" text;--> statement-breakpoint
ALTER TABLE "app"."gacha_archive" ADD COLUMN "records_blob" "bytea";--> statement-breakpoint
ALTER TABLE "app"."gacha_archive" ADD COLUMN "record_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."gacha_archive" ADD COLUMN "summary_cache" jsonb;--> statement-breakpoint
ALTER TABLE "app"."gacha_archive" ADD CONSTRAINT "gacha_archive_storage_version_check" CHECK ("app"."gacha_archive"."storage_version" IN (0, 1));--> statement-breakpoint
ALTER TABLE "app"."gacha_archive" ADD CONSTRAINT "gacha_archive_record_count_check" CHECK ("app"."gacha_archive"."record_count" >= 0);