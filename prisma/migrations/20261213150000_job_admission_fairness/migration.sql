BEGIN;
SET LOCAL lock_timeout = '3s';
CREATE TABLE "JobClaimScanCursor" (
    "agencyId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL REFERENCES "WorkerDevice"("id") ON DELETE CASCADE,
    "mode" TEXT NOT NULL,
    "revision" BIGINT NOT NULL DEFAULT 1,
    "progress" JSONB NOT NULL,
    PRIMARY KEY ("agencyId","deviceId","mode")
);

CREATE TABLE "JobCapacityTurn" (
    "kind" TEXT NOT NULL,
    "agencyId" TEXT NOT NULL REFERENCES "Agency"("id") ON DELETE CASCADE,
    "lastGrantAt" TIMESTAMP(3) NOT NULL,
    PRIMARY KEY ("kind","agencyId")
);
COMMIT;
