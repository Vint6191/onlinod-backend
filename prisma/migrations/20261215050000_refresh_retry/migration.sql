BEGIN;
SET LOCAL lock_timeout='3s';

-- Historical revocations have no proven successor. Keep both columns NULL.
-- The reference is resolved by primary key, and intentionally has no FK:
-- normal history retention may delete an expired successor independently.
ALTER TABLE public."RefreshSession"
  ADD COLUMN "rotatedAt" TIMESTAMP(3),
  ADD COLUMN "replacedBySessionId" TEXT;
COMMIT;
