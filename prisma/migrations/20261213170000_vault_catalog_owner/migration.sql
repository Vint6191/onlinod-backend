BEGIN;
SET LOCAL lock_timeout = '3s';
-- Existing JobInstance, snapshot and staging data stay intact. A missing row
-- means an unadopted legacy catalog, never an implicit permission to resume.
CREATE TABLE "VaultCatalogOwner" (
    "agencyId" TEXT NOT NULL REFERENCES "Agency"("id") ON DELETE CASCADE,
    "creatorId" TEXT NOT NULL REFERENCES "CreatorAccount"("id") ON DELETE CASCADE,
    "generation" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "decisionRevision" BIGINT NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'UTC'),
    PRIMARY KEY ("agencyId", "creatorId"),
    CONSTRAINT "VaultCatalogOwner_status_check"
      CHECK ("status" IN ('ACTIVE', 'PAUSED', 'CANCELLED', 'COMPLETED', 'FAILED'))
);
COMMIT;
