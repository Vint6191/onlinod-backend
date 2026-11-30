-- Additive OF gate evidence and cooldown. No backfill or default is applied to
-- the populated gate table. Do not remove these records when rolling code back.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "OfProviderRequestGateState"
  ADD COLUMN "providerCooldownUntil" TIMESTAMP(3),
  ADD COLUMN "providerCooldownEventAt" TIMESTAMP(3),
  ADD COLUMN "providerCooldownDeviceId" TEXT,
  ADD COLUMN "providerCooldownUserId" TEXT,
  ADD COLUMN "providerCooldownRetryAfter" TEXT,
  ADD COLUMN "providerCooldownPermitId" TEXT;

-- Evidence is intentionally independent of the mutable active-permit slot and
-- of device/creator deletion. Indexed retention removes orphaned evidence too.
CREATE TABLE "OfProviderRequestGatePermit" (
  "permitId" TEXT NOT NULL,
  "agencyId" TEXT NOT NULL,
  "creatorId" TEXT NOT NULL,
  "deviceId" TEXT NOT NULL,
  "userId" TEXT,
  "capability" TEXT NOT NULL,
  "grantedAt" TIMESTAMP(3) NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "reportUntil" TIMESTAMP(3) NOT NULL,
  "retainUntil" TIMESTAMP(3) NOT NULL,
  "startedAt" TIMESTAMP(3),
  "canceledAt" TIMESTAMP(3),
  CONSTRAINT "OfProviderRequestGatePermit_pkey" PRIMARY KEY ("permitId")
);
CREATE INDEX "OfProviderRequestGatePermit_retention_idx"
  ON "OfProviderRequestGatePermit" ("retainUntil", "permitId");

-- One physical response per permit. A retry reads this receipt rather than
-- applying Retry-After again from a later server clock.
CREATE TABLE "OfProviderRequestGateRateLimit" (
  "creatorId" TEXT NOT NULL,
  "permitId" TEXT NOT NULL,
  "agencyId" TEXT NOT NULL,
  "deviceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "capability" TEXT NOT NULL,
  "rawRetryAfter" TEXT,
  "firstAcceptedAt" TIMESTAMP(3) NOT NULL,
  "candidateUntil" TIMESTAMP(3) NOT NULL,
  "retainUntil" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OfProviderRequestGateRateLimit_pkey" PRIMARY KEY ("creatorId", "permitId")
);
CREATE INDEX "OfProviderRequestGateRateLimit_retention_idx"
  ON "OfProviderRequestGateRateLimit" ("retainUntil", "creatorId", "permitId");
COMMIT;
