-- Applied after the exact dialogs-v1.sql catalog and receipt have been verified.
-- Metadata only on PostgreSQL 11+. Existing prices and message bodies are untouched.
ALTER TABLE public.dialog_archive_message ALTER COLUMN price_cents DROP NOT NULL;
ALTER TABLE public.dialog_archive_day ADD COLUMN unknown_count bigint NOT NULL DEFAULT 0;
ALTER TABLE public.dialog_archive_scope ADD COLUMN observation_key uuid;
