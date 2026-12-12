-- Existing send outcomes and leases remain untouched. A wait is anchored once,
-- when the original observation reaches the account transaction.
BEGIN;
ALTER TABLE "AgencyTelegramMtprotoAccount"
  ADD COLUMN "sendPauseUntil" TIMESTAMP(3),
  ADD COLUMN "sendPauseObservation" JSONB;
ALTER TABLE "TelegramDeliveryIntent" ADD COLUMN "providerWait" JSONB;
COMMIT;
