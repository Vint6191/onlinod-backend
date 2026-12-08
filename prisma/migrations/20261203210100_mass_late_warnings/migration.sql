-- Additive history: no rewrite/backfill or locks on populated product tables.
-- The relation is created with a new explicit CREATE intent, under its model fence.
CREATE TABLE "MassIntentReplacement" (
 "id" TEXT PRIMARY KEY,
 "agencyId" TEXT NOT NULL, "creatorId" TEXT NOT NULL,
 "oldWriteId" TEXT NOT NULL, "oldWriteCommitRevision" INTEGER NOT NULL CHECK ("oldWriteCommitRevision">0),
 "replacementWriteId" TEXT NOT NULL,
 "oldDispatchId" TEXT, "replacementDispatchId" TEXT,
 "oldKind" TEXT NOT NULL, "replacementKind" TEXT NOT NULL,
 "unknownClosedAt" TIMESTAMP(3) NOT NULL, "replacementCreatedAt" TIMESTAMP(3) NOT NULL,
 "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'UTC'),
 CONSTRAINT "MassIntentReplacement_attempt_key" UNIQUE ("oldWriteId","oldWriteCommitRevision","replacementWriteId"),
 CHECK ("oldWriteId"<>"replacementWriteId"),
 CHECK ("oldKind" IN ('MASS_QUEUE_CREATE','MASS_NATIVE_QUEUE_CREATE') AND "replacementKind" IN ('MASS_QUEUE_CREATE','MASS_NATIVE_QUEUE_CREATE'))
);
CREATE INDEX "MassIntentReplacement_scope_idx" ON "MassIntentReplacement"("agencyId","creatorId","oldWriteId","oldWriteCommitRevision");
CREATE TABLE "MassLateReceiptFact" (
 "id" TEXT PRIMARY KEY REFERENCES "MassIntentReplacement"("id") ON DELETE RESTRICT,
 "agencyId" TEXT NOT NULL, "creatorId" TEXT NOT NULL,
 "oldWriteId" TEXT NOT NULL, "oldWriteCommitRevision" INTEGER NOT NULL,
 "replacementWriteId" TEXT NOT NULL, "replacementWriteCommitRevision" INTEGER,
 "queueId" TEXT NOT NULL,
 "detectedAt" TIMESTAMP(3) NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'UTC'),
 "viewedAt" TIMESTAMP(3), "viewedByUserId" TEXT, "viewedByMemberId" TEXT, "viewedByDeviceId" TEXT,
 CHECK (("viewedAt" IS NULL AND "viewedByUserId" IS NULL AND "viewedByMemberId" IS NULL AND "viewedByDeviceId" IS NULL)
     OR ("viewedAt" IS NOT NULL AND "viewedByUserId" IS NOT NULL AND "viewedByMemberId" IS NOT NULL AND "viewedByDeviceId" IS NOT NULL))
);
CREATE INDEX "MassLateReceiptFact_scope_idx" ON "MassLateReceiptFact"("agencyId","creatorId","detectedAt" DESC,"id" DESC);
CREATE INDEX "MassLateReceiptFact_viewed_idx" ON "MassLateReceiptFact"("viewedAt","id") WHERE "viewedAt" IS NOT NULL;
CREATE TABLE "MassLateReceiptWarning" (
 "factId" TEXT PRIMARY KEY REFERENCES "MassLateReceiptFact"("id") ON DELETE RESTRICT
);
CREATE FUNCTION mass_late_history_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'MASS causal history is retained'; END IF;
 IF TG_TABLE_NAME='MassLateReceiptFact' THEN
  IF OLD."viewedAt" IS NULL
    AND (to_jsonb(NEW)-ARRAY['viewedAt','viewedByUserId','viewedByMemberId','viewedByDeviceId'])
       IS NOT DISTINCT FROM (to_jsonb(OLD)-ARRAY['viewedAt','viewedByUserId','viewedByMemberId','viewedByDeviceId'])
 THEN RETURN NEW; END IF;
 END IF;
 IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
 RAISE EXCEPTION 'MASS causal history is immutable';
END $$;
CREATE TRIGGER "MassIntentReplacement_immutable" BEFORE UPDATE OR DELETE ON "MassIntentReplacement" FOR EACH ROW EXECUTE FUNCTION mass_late_history_immutable();
CREATE TRIGGER "MassLateReceiptFact_immutable" BEFORE UPDATE OR DELETE ON "MassLateReceiptFact" FOR EACH ROW EXECUTE FUNCTION mass_late_history_immutable();

-- One physical grant, its first closed observation and its exact proof/ACK.
-- No FK to the mutable delivery: attempt evidence survives projection retention.
CREATE TABLE "MassWriteAttempt" (
 "writeId" TEXT NOT NULL, "writeCommitRevision" INTEGER NOT NULL CHECK ("writeCommitRevision">0),
 "agencyId" TEXT NOT NULL, "creatorId" TEXT NOT NULL, "kind" TEXT NOT NULL,
 "binding" JSONB NOT NULL, "writeCommitAt" TIMESTAMP(3) NOT NULL,
 "tokenHashes" TEXT[] NOT NULL DEFAULT '{}', "observation" JSONB,
 "receipt" JSONB, "acknowledgement" JSONB, "settledAt" TIMESTAMP(3),
 PRIMARY KEY ("writeId","writeCommitRevision"),
 CHECK ("kind" IN ('MASS_QUEUE_CREATE','MASS_QUEUE_CANCEL','MASS_NATIVE_QUEUE_CREATE','MASS_NATIVE_QUEUE_CANCEL')),
 CHECK (("receipt" IS NULL AND "acknowledgement" IS NULL AND "settledAt" IS NULL)
     OR ("receipt" IS NOT NULL AND "acknowledgement" IS NOT NULL AND "settledAt" IS NOT NULL))
);
CREATE INDEX "MassWriteAttempt_scope_idx" ON "MassWriteAttempt"("agencyId","creatorId","writeCommitAt" DESC,"writeId","writeCommitRevision");
CREATE FUNCTION mass_write_attempt_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'MASS attempt evidence is retained'; END IF;
 IF (to_jsonb(NEW)-ARRAY['tokenHashes','observation','receipt','acknowledgement','settledAt']) IS DISTINCT FROM
    (to_jsonb(OLD)-ARRAY['tokenHashes','observation','receipt','acknowledgement','settledAt'])
    OR NOT NEW."tokenHashes" @> OLD."tokenHashes"
    OR (OLD."observation" IS NOT NULL AND NEW."observation" IS DISTINCT FROM OLD."observation")
    OR (OLD."receipt" IS NOT NULL AND ROW(NEW."receipt",NEW."acknowledgement",NEW."settledAt") IS DISTINCT FROM ROW(OLD."receipt",OLD."acknowledgement",OLD."settledAt"))
 THEN RAISE EXCEPTION 'MASS attempt binding and accepted result are immutable'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER "MassWriteAttempt_immutable" BEFORE UPDATE OR DELETE ON "MassWriteAttempt" FOR EACH ROW EXECUTE FUNCTION mass_write_attempt_immutable();
