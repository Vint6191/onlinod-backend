BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "AutomationContentCandidate"
  ADD COLUMN "decisionRevision" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "manualDecision" TEXT;
ALTER TABLE "AutomationDelivery" ADD COLUMN "controlPausedFrom" TEXT;
CREATE TABLE "AutomationControlTransition" (
  "id" BIGSERIAL PRIMARY KEY,
  "agencyId" TEXT NOT NULL,
  "scopeKey" TEXT NOT NULL,
  "creatorId" TEXT,
  "moduleKey" TEXT,
  "mode" TEXT NOT NULL,
  "total" INTEGER,
  "processed" INTEGER NOT NULL DEFAULT 0,
  "changedDeliveries" INTEGER NOT NULL DEFAULT 0,
  "changedJobs" INTEGER NOT NULL DEFAULT 0,
  "nextRunAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AutomationControlTransition_agencyId_scopeKey_fkey"
    FOREIGN KEY ("agencyId","scopeKey") REFERENCES "AutomationControlState"("agencyId","scopeKey")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AutomationControlTransition_agencyId_id_idx" ON "AutomationControlTransition"("agencyId","id");
CREATE INDEX "AutomationControlTransition_nextRunAt_id_idx" ON "AutomationControlTransition"("nextRunAt","id");
COMMIT;
