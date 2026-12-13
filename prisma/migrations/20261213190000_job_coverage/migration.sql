BEGIN;
SET LOCAL lock_timeout = '3s';
-- Result evidence belongs to a single job and a single subject. Reuse is
-- constrained by the entire demand identity and the original deadline.
CREATE TABLE "FanPointReceipt" (
  "jobId" TEXT NOT NULL REFERENCES "JobInstance"("id") ON DELETE CASCADE,
  "fanId" TEXT NOT NULL,
  "agencyId" TEXT NOT NULL,
  "creatorId" TEXT NOT NULL,
  "demandKey" TEXT NOT NULL,
  "outcome" TEXT NOT NULL,
  "confirmedAt" TIMESTAMPTZ NOT NULL,
  "freshUntil" TIMESTAMPTZ,
  "retryAt" TIMESTAMPTZ,
  "code" TEXT,
  PRIMARY KEY ("jobId", "fanId")
);
CREATE INDEX "FanPointReceipt_demand_idx" ON "FanPointReceipt"
  ("agencyId", "creatorId", "demandKey", "fanId", "confirmedAt" DESC);
-- Background maintenance only. No scan of job payloads during application boot.
CREATE INDEX "JobInstance_unverified_analytics_completion_idx" ON "JobInstance" ("id")
  WHERE "status" IN ('CLAIMED','SCHEDULED')
    AND "jobKey" IN ('fetch_earnings','fetch_campaigns','financial_transactions_scan')
    AND "continuation"->>'driverPhase' = 'complete'
    AND ("continuation"->>'validationVersion') IS DISTINCT FROM '1';
CREATE OR REPLACE FUNCTION public.onlinod_sync_creator_task_activity()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW."creatorId" IS NULL OR NEW."agencyId" IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW."status" NOT IN ('CLAIMED', 'PUBLISHING', 'SCHEDULED', 'PAUSED', 'DONE', 'PARTIAL', 'FAILED', 'CANCELLED') THEN
    RETURN NEW;
  END IF;

  -- A future SCHEDULED job is not activity yet. If a previously-started job is
  -- requeued, startedAt/claimedAt remains populated and the same activity row
  -- is updated instead of disappearing from the 30-day history.
  IF NEW."status" = 'SCHEDULED' AND NEW."startedAt" IS NULL AND NEW."claimedAt" IS NULL THEN
    RETURN NEW;
  END IF;

  INSERT INTO "CreatorTaskActivity" (
    "id", "agencyId", "creatorId", "jobId", "jobKey", "mode", "stage", "status",
    "detail", "lastError", "startedAt", "completedAt", "createdAt", "updatedAt"
  ) VALUES (
    NEW."id" || ':activity',
    NEW."agencyId",
    NEW."creatorId",
    NEW."id",
    NEW."jobKey",
    COALESCE(NEW."params"->>'analyticsSyncKind', NEW."params"->>'financialMode', NEW."params"->>'campaignMode', NEW."params"->>'notificationMode'),
    NEW."params"->>'analyticsSyncStage',
    NEW."status",
    LEFT(COALESCE(NEW."progress"->>'message', ''), 500),
    LEFT(COALESCE(NEW."lastError", ''), 2000),
    COALESCE(NEW."startedAt", NEW."claimedAt"),
    NEW."completedAt",
    COALESCE(NEW."createdAt", (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')),
    (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
  )
  ON CONFLICT ("jobId") DO UPDATE SET
    "jobKey" = EXCLUDED."jobKey",
    "mode" = EXCLUDED."mode",
    "stage" = EXCLUDED."stage",
    "status" = EXCLUDED."status",
    "detail" = NULLIF(EXCLUDED."detail", ''),
    "lastError" = NULLIF(EXCLUDED."lastError", ''),
    "startedAt" = COALESCE("CreatorTaskActivity"."startedAt", EXCLUDED."startedAt"),
    "completedAt" = EXCLUDED."completedAt",
    "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC');

  RETURN NEW;
END;
$function$;
COMMIT;
