-- A receipt must survive unrelated updates to the bump diagnostic payload.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "AutomationBumpFanState" ADD COLUMN IF NOT EXISTS "presenceReceipts" JSONB;
COMMIT;
