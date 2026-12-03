-- Additive, empty history tables. Existing delivery rows are imported lazily
-- under their model fence; this migration does not guess historical bindings.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE "CustomManualPermissionRequest" (
  "agencyId" TEXT NOT NULL,
  "deviceId" TEXT NOT NULL,
  "permissionRequestId" TEXT NOT NULL,
  "creatorId" TEXT NOT NULL,
  "actorUserId" TEXT NOT NULL,
  "requestDigest" TEXT NOT NULL,
  "writeId" TEXT NOT NULL,
  "writeCommitRevision" INTEGER NOT NULL,
  "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CustomManualPermissionRequest_pkey" PRIMARY KEY ("agencyId","deviceId","permissionRequestId"),
  CONSTRAINT "CustomManualPermissionRequest_attempt_key" UNIQUE ("writeId","writeCommitRevision"),
  CONSTRAINT "CustomManualPermissionRequest_revision_check" CHECK ("writeCommitRevision">0),
  CONSTRAINT "CustomManualPermissionRequest_agencyId_fkey" FOREIGN KEY ("agencyId") REFERENCES "Agency"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "CustomManualWriteAttempt" (
  "writeId" TEXT NOT NULL,
  "writeCommitRevision" INTEGER NOT NULL,
  "agencyId" TEXT NOT NULL,
  "creatorId" TEXT NOT NULL,
  "deviceId" TEXT NOT NULL,
  "actorUserId" TEXT NOT NULL,
  "actorMemberId" TEXT NOT NULL,
  "permissionRequestId" TEXT NOT NULL,
  "requestDigest" TEXT NOT NULL,
  "binding" JSONB NOT NULL,
  "tokenHashes" JSONB NOT NULL,
  "receipt" JSONB,
  "acknowledgement" JSONB,
  "settledAt" TIMESTAMP(3),
  "clientAcknowledgedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CustomManualWriteAttempt_pkey" PRIMARY KEY ("writeId","writeCommitRevision"),
  CONSTRAINT "CustomManualWriteAttempt_permission_key" UNIQUE ("agencyId","deviceId","permissionRequestId"),
  CONSTRAINT "CustomManualWriteAttempt_revision_check" CHECK ("writeCommitRevision">0),
  CONSTRAINT "CustomManualWriteAttempt_json_check" CHECK (jsonb_typeof("binding")='object' AND jsonb_typeof("tokenHashes")='array'),
  CONSTRAINT "CustomManualWriteAttempt_receipt_check" CHECK (("receipt" IS NULL AND "acknowledgement" IS NULL AND "settledAt" IS NULL AND "clientAcknowledgedAt" IS NULL)
    OR ("receipt" IS NOT NULL AND "acknowledgement" IS NOT NULL AND "settledAt" IS NOT NULL)),
  CONSTRAINT "CustomManualWriteAttempt_agencyId_fkey" FOREIGN KEY ("agencyId") REFERENCES "Agency"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
-- Deliberately no FK to mutable AutomationDelivery: accepted historical ACKs
-- must survive normal archival of the logical row. Tenant deletion still owns
-- erasure through the Agency FK. Minimal permission tombstones have no TTL.
CREATE INDEX "CustomManualWriteAttempt_retention_idx" ON "CustomManualWriteAttempt"
  (GREATEST("clientAcknowledgedAt","settledAt"),"writeId","writeCommitRevision")
  WHERE "receipt" IS NOT NULL AND "acknowledgement" IS NOT NULL AND "settledAt" IS NOT NULL AND "clientAcknowledgedAt" IS NOT NULL;
CREATE INDEX "CustomManualWriteAttempt_scope_idx" ON "CustomManualWriteAttempt" ("agencyId","creatorId","writeId","writeCommitRevision");

-- Existing debt can be large. The retention owner checks only this exact
-- consumer, rather than scanning all debt for each of its bounded candidates.
-- Operators may prebuild this exact index CONCURRENTLY before the cutover.
CREATE INDEX IF NOT EXISTS "CustomManualAttempt_projection_debt_idx"
  ON "ProviderOperationalDebt" ("agencyId","creatorId","objectId")
  WHERE "debtClass"='CUSTOM_EXTERNAL_PROJECTION_DEBT' AND "objectType"='AutomationDelivery';
DO $validation$
DECLARE candidate RECORD;
BEGIN
  SELECT i.indisvalid, i.indisready, i.indislive, pg_get_indexdef(i.indexrelid) AS definition
    INTO candidate FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
    JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname='CustomManualAttempt_projection_debt_idx';
  IF NOT FOUND OR NOT candidate.indisvalid OR NOT candidate.indisready OR NOT candidate.indislive
    OR candidate.definition <> 'CREATE INDEX "CustomManualAttempt_projection_debt_idx" ON public."ProviderOperationalDebt" USING btree ("agencyId", "creatorId", "objectId") WHERE (("debtClass" = ''CUSTOM_EXTERNAL_PROJECTION_DEBT''::text) AND ("objectType" = ''AutomationDelivery''::text))' THEN
    RAISE EXCEPTION 'CUSTOM_MANUAL_ATTEMPT_PROJECTION_DEBT_INDEX_INVALID';
  END IF;
END;
$validation$;

CREATE FUNCTION public.onlinod_custom_manual_attempt_immutable() RETURNS trigger
LANGUAGE plpgsql AS $function$
BEGIN
  IF ROW(NEW."writeId",NEW."writeCommitRevision",NEW."agencyId",NEW."creatorId",NEW."deviceId",NEW."actorUserId",NEW."actorMemberId",NEW."permissionRequestId",NEW."requestDigest",NEW."binding",NEW."createdAt")
     IS DISTINCT FROM ROW(OLD."writeId",OLD."writeCommitRevision",OLD."agencyId",OLD."creatorId",OLD."deviceId",OLD."actorUserId",OLD."actorMemberId",OLD."permissionRequestId",OLD."requestDigest",OLD."binding",OLD."createdAt") THEN
    RAISE EXCEPTION 'CUSTOM_MANUAL_ATTEMPT_BINDING_IMMUTABLE';
  END IF;
  IF NOT (OLD."tokenHashes" <@ NEW."tokenHashes") OR (OLD."receipt" IS NOT NULL AND NEW."tokenHashes" IS DISTINCT FROM OLD."tokenHashes") THEN
    RAISE EXCEPTION 'CUSTOM_MANUAL_ATTEMPT_CAPABILITY_IMMUTABLE';
  END IF;
  IF OLD."receipt" IS NOT NULL AND ROW(NEW."receipt",NEW."acknowledgement",NEW."settledAt") IS DISTINCT FROM ROW(OLD."receipt",OLD."acknowledgement",OLD."settledAt") THEN
    RAISE EXCEPTION 'CUSTOM_MANUAL_ATTEMPT_RECEIPT_IMMUTABLE';
  END IF;
  IF OLD."clientAcknowledgedAt" IS NOT NULL AND NEW."clientAcknowledgedAt" IS DISTINCT FROM OLD."clientAcknowledgedAt" THEN
    RAISE EXCEPTION 'CUSTOM_MANUAL_ATTEMPT_CONSUMPTION_IMMUTABLE';
  END IF;
  RETURN NEW;
END;
$function$;
CREATE TRIGGER onlinod_custom_manual_attempt_immutable BEFORE UPDATE ON "CustomManualWriteAttempt"
FOR EACH ROW EXECUTE FUNCTION public.onlinod_custom_manual_attempt_immutable();

CREATE FUNCTION public.onlinod_custom_manual_permission_immutable() RETURNS trigger
LANGUAGE plpgsql AS $function$
BEGIN
  IF NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'CUSTOM_MANUAL_PERMISSION_IDENTITY_IMMUTABLE'; END IF;
  RETURN NEW;
END;
$function$;
CREATE TRIGGER onlinod_custom_manual_permission_immutable BEFORE UPDATE ON "CustomManualPermissionRequest"
FOR EACH ROW EXECUTE FUNCTION public.onlinod_custom_manual_permission_immutable();
COMMIT;
