-- PW-01/PW-02. No guessed release state for existing physical attempts.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
CREATE TABLE "CustomManualPermissionLifecycle" (
  "agencyId" text NOT NULL REFERENCES "Agency"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "deviceId" text NOT NULL,
  "permissionRequestId" text NOT NULL,
  "creatorId" text NOT NULL,
  "actorUserId" text NOT NULL,
  "actorMemberId" text NOT NULL,
  "accessEpoch" integer NOT NULL,
  "requestDigest" text NOT NULL,
  "stage" text NOT NULL,
  "reason" text,
  "acceptUntil" timestamp(3) NOT NULL,
  "heldUntil" timestamp(3),
  "releasedAt" timestamp(3),
  "closedAt" timestamp(3),
  "writeId" text,
  "writeCommitRevision" integer,
  PRIMARY KEY ("agencyId","deviceId","permissionRequestId"),
  CONSTRAINT "CustomManualPermissionLifecycle_attempt_key" UNIQUE ("writeId","writeCommitRevision"),
  CONSTRAINT "CustomManualPermissionLifecycle_state" CHECK (
    (stage IN ('INTENT','DENIED') AND "writeId" IS NULL AND "writeCommitRevision" IS NULL AND "heldUntil" IS NULL AND "releasedAt" IS NULL)
    OR (stage IN ('HELD','RELEASED','CANCELED') AND "writeId" IS NOT NULL AND "writeCommitRevision" IS NOT NULL
      AND "writeCommitRevision">0 AND "heldUntil" IS NOT NULL AND
      ((stage='HELD' AND "releasedAt" IS NULL) OR (stage='RELEASED' AND "releasedAt" IS NOT NULL) OR stage='CANCELED'))
  ),
  CONSTRAINT "CustomManualPermissionLifecycle_outcome" CHECK (
    (stage IN ('DENIED','CANCELED')) = ("closedAt" IS NOT NULL AND reason IS NOT NULL)
  )
);
CREATE INDEX "CustomManualPermissionLifecycle_due" ON "CustomManualPermissionLifecycle" ("heldUntil","agencyId","creatorId") WHERE stage='HELD';
COMMIT;
