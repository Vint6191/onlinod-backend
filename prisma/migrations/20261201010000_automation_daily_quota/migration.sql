-- Fixed, conservative cutover accounting. Drain affected old workers before
-- deploying: previously issued physical permissions cannot be revoked by DDL.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
-- One stable snapshot; these SHARE locks block DML, not ordinary reads.
LOCK TABLE "Agency", "CreatorAccount", "WorkspaceSetting", "AutomationDelivery" IN SHARE MODE;

CREATE TABLE "AutomationDailyQuotaCalendar" (
  "agencyId" TEXT NOT NULL PRIMARY KEY,
  "periodId" TEXT NOT NULL,
  "timezone" TEXT NOT NULL,
  "day" TEXT NOT NULL,
  "periodStart" TIMESTAMP(3) NOT NULL,
  "periodEnd" TIMESTAMP(3) NOT NULL,
  "windowStart" TIMESTAMP(3) NOT NULL,
  "pendingTimezone" TEXT,
  "pendingTimezoneEffectiveAt" TIMESTAMP(3),
  "seededAt" TIMESTAMP(3) NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AutomationDailyQuotaCalendar_window_check" CHECK ("windowStart" <= "periodStart" AND "periodStart" < "periodEnd")
);
CREATE TABLE "AutomationDailyQuotaGrant" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "agencyId" TEXT NOT NULL,
  "creatorId" TEXT NOT NULL,
  "deliveryId" TEXT NOT NULL,
  "writeCommitRevision" INTEGER NOT NULL,
  "quotaKind" TEXT NOT NULL,
  "quotaKey" TEXT NOT NULL DEFAULT '',
  "periodId" TEXT NOT NULL,
  "day" TEXT NOT NULL,
  "timezone" TEXT NOT NULL,
  "chargedAt" TIMESTAMP(3) NOT NULL,
  "validUntil" TIMESTAMP(3) NOT NULL,
  "weight" INTEGER NOT NULL DEFAULT 1,
  "legacy" BOOLEAN NOT NULL DEFAULT FALSE,
  "userId" TEXT,
  "deviceId" TEXT,
  "gatePermitId" TEXT,
  "unusedGateCanceledAt" TIMESTAMP(3),
  "releasedAt" TIMESTAMP(3),
  "evidence" JSONB NOT NULL DEFAULT '{}',
  CONSTRAINT "AutomationDailyQuotaGrant_weight_check" CHECK ("weight" > 0 AND "writeCommitRevision" >= 0),
  CONSTRAINT "AutomationDailyQuotaGrant_attempt_key" UNIQUE ("agencyId","creatorId","deliveryId","writeCommitRevision","quotaKind","quotaKey")
);
CREATE INDEX "AutomationDailyQuotaGrant_window_idx" ON "AutomationDailyQuotaGrant" ("agencyId","creatorId","quotaKind","quotaKey","chargedAt") WHERE "releasedAt" IS NULL;
CREATE UNIQUE INDEX "AutomationDailyQuotaGrant_gate_idx" ON "AutomationDailyQuotaGrant" ("gatePermitId") WHERE "gatePermitId" IS NOT NULL;
CREATE INDEX "AutomationDailyQuotaGrant_unused_idx" ON "AutomationDailyQuotaGrant" ("unusedGateCanceledAt","id") WHERE "releasedAt" IS NULL AND "unusedGateCanceledAt" IS NOT NULL;

WITH instant AS MATERIALIZED (SELECT clock_timestamp() AS at), zones AS MATERIALIZED (
  SELECT a.id AS "agencyId", i.at, COALESCE(t.name,'UTC') AS zone
  FROM "Agency" a CROSS JOIN instant i
  LEFT JOIN "WorkspaceSetting" s ON s."agencyId"=a.id AND s.key='timezone'
  LEFT JOIN pg_timezone_names t ON lower(t.name)=lower(s.value #>> '{}')
), windows AS (
 SELECT *, date_trunc('day',at AT TIME ZONE zone) AS local_start FROM zones
)
INSERT INTO "AutomationDailyQuotaCalendar" ("agencyId","periodId","timezone","day","periodStart","periodEnd","windowStart","seededAt","updatedAt")
SELECT "agencyId", 'quota-period:' || md5("agencyId" || '|' || local_start::text || '|' || zone), zone,
 to_char(local_start,'YYYY-MM-DD'),
 (local_start AT TIME ZONE zone) AT TIME ZONE 'UTC',
 ((local_start+INTERVAL '1 day') AT TIME ZONE zone) AT TIME ZONE 'UTC',
 (local_start AT TIME ZONE zone) AT TIME ZONE 'UTC', at AT TIME ZONE 'UTC', at AT TIME ZONE 'UTC'
FROM windows;

-- A row matches the union once. Mutable legacy writeCommitAt cannot reconstruct
-- earlier revisions: max(1,revision) is an explicit conservative upper bound.
-- Missing legacy comment template IDs debit every template via the '*' key.
INSERT INTO "AutomationDailyQuotaGrant" ("id","agencyId","creatorId","deliveryId","writeCommitRevision","quotaKind","quotaKey","periodId","day","timezone","chargedAt","validUntil","weight","legacy","evidence")
SELECT 'quota-legacy:' || d.id, d."agencyId",d."creatorId",d.id,GREATEST(0,d."writeCommitRevision"),
 CASE WHEN d."moduleKey"='bumps' THEN 'BUMPS_SEND' WHEN d."actionType"='SFS_FOLLOW_TARGET' THEN 'SFS_FOLLOW' WHEN d."actionType"='SFS_LIKE_COMMENT' THEN 'SFS_COMMENT_LIKE' ELSE 'SFS_COMMENT_TEMPLATE' END,
 CASE WHEN d."actionType"='SFS_COMMENT_POST' THEN COALESCE(NULLIF(btrim(d.payload->>'templateId'),''),'*') ELSE '' END,
 c."periodId",c.day,c.timezone,c."seededAt",c."periodEnd",GREATEST(1,d."writeCommitRevision"),TRUE,
 jsonb_build_object('basis','LEGACY_CONSERVATIVE_UNION','status',d.status,'originalWriteCommitAt',d."writeCommitAt",'originalFinishedAt',d."finishedAt",'originalRevision',d."writeCommitRevision")
FROM "AutomationDelivery" d JOIN "AutomationDailyQuotaCalendar" c ON c."agencyId"=d."agencyId"
WHERE ((d."moduleKey"='bumps' AND d."actionType"='SEND_MESSAGE') OR (d."moduleKey"='sfs' AND d."actionType" IN ('SFS_FOLLOW_TARGET','SFS_LIKE_COMMENT','SFS_COMMENT_POST')))
AND (
 (d.status='COMPLETED' AND d."finishedAt">=c."windowStart" AND d."finishedAt"<c."periodEnd"
  AND NOT (d."writeCommitAt" IS NULL AND lower(COALESCE(d.result->>'code','')) IN ('already_followed','already_liked','already_commented')))
 OR (d."writeCommitAt">=c."windowStart" AND d."writeCommitAt"<c."periodEnd")
 OR (d."writeCommitAt" IS NOT NULL AND d.status IN ('COMPLETED','FAILED','SKIPPED','CANCELED') AND d."finishedAt">=c."windowStart" AND d."finishedAt"<c."periodEnd")
 OR (d."writeCommitAt" IS NOT NULL AND (
  d.status IN ('QUEUED','CLAIMED','RUNNING','COMMITTING','RECONCILE_REQUIRED','RETRY_SCHEDULED','PAUSED')
  OR d."failureCategory"='OUTCOME_UNKNOWN_RECONCILE'
  OR upper(COALESCE(d.result->>'outcomeState','')) IN ('UNKNOWN','RECONCILE_REQUIRED','ON_WIRE_UNKNOWN','UNRESOLVED_DO_NOT_RETRY')
  OR lower(COALESCE(d."failureCode",'')) IN ('write_outcome_unknown','outcome_unresolved_do_not_retry','send_result_unknown','comment_result_unknown')
 ))
);

-- Copy only server-owned cancellation proof. This does not itself refund or
-- transition a delivery; the model-fenced release path owns those mutations.
CREATE FUNCTION public.onlinod_snapshot_daily_quota_unused_gate() RETURNS trigger
LANGUAGE plpgsql AS $function$
BEGIN
 IF NEW."canceledAt" IS NOT NULL AND NEW."startedAt" IS NULL AND NEW.capability='write' THEN
  UPDATE "AutomationDailyQuotaGrant" SET "unusedGateCanceledAt"=COALESCE("unusedGateCanceledAt",NEW."canceledAt")
  WHERE "gatePermitId"=NEW."permitId" AND "agencyId"=NEW."agencyId" AND "creatorId"=NEW."creatorId"
    AND "userId"=NEW."userId" AND "deviceId"=NEW."deviceId" AND "releasedAt" IS NULL AND NOT legacy;
 END IF;
 RETURN NEW;
END;
$function$;
CREATE TRIGGER onlinod_daily_quota_unused_gate AFTER UPDATE OF "canceledAt" ON "OfProviderRequestGatePermit"
FOR EACH ROW EXECUTE FUNCTION public.onlinod_snapshot_daily_quota_unused_gate();

-- Do not silently commit a seed which became yesterday during migration.
DO $guard$
BEGIN
 IF EXISTS (SELECT 1 FROM "AutomationDailyQuotaCalendar" WHERE "periodEnd" <= clock_timestamp() AT TIME ZONE 'UTC') THEN
  RAISE EXCEPTION 'AUTOMATION_QUOTA_MIGRATION_PERIOD_ROLLED_RETRY';
 END IF;
END;
$guard$;
COMMIT;
