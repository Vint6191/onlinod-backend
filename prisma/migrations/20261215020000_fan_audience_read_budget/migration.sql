BEGIN;
SET LOCAL lock_timeout = '3s';
-- Each receipt belongs to an exact subject, demand and job. Older receipts
-- and consumers outside the audience path carry neither value.
ALTER TABLE "FanPointReceipt"
  ADD COLUMN "audienceAttempt" SMALLINT,
  ADD COLUMN "audienceGrantedAt" TIMESTAMPTZ;
COMMIT;
