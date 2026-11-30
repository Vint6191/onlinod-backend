ALTER TABLE "CreatorSubscriptionEvent"
  ADD COLUMN "stableIdentityKind" text,
  ADD COLUMN "stableIdentityValue" text,
  ADD COLUMN "stableIdentityLifecycle" text,
  ADD COLUMN "moneyAuthorityKind" text NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN "moneyAuthorityAt" timestamp(3),
  ADD COLUMN "moneyAuthorityId" text,
  ADD COLUMN "moneyConflict" boolean NOT NULL DEFAULT false,
  ADD COLUMN "moneyConflictAt" timestamp(3);
-- Outcomes are immutable source-page evidence, separate from relational batch metadata.
CREATE TABLE "CreatorSubscriptionPageReceipt" (
  "batchId" text PRIMARY KEY,
  outcomes jsonb NOT NULL,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CreatorSubscriptionPageReceipt_batch_fkey" FOREIGN KEY ("batchId") REFERENCES "AnalyticsIngestBatch"(id) ON DELETE CASCADE
);
CREATE FUNCTION public.onlinod_subscription_page_receipt_immutable_v1()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='SUBSCRIPTION_PAGE_RECEIPT_IMMUTABLE';
END $$;
CREATE TRIGGER "CreatorSubscriptionPageReceipt_immutable_v1"
  BEFORE UPDATE ON "CreatorSubscriptionPageReceipt"
  FOR EACH ROW EXECUTE FUNCTION public.onlinod_subscription_page_receipt_immutable_v1();
ALTER TABLE "CreatorRealtimeReceipt" ADD COLUMN "subscriptionOutcome" jsonb;
CREATE TABLE "CreatorSubscriptionIdentity" (
  id text PRIMARY KEY,
  "agencyId" text NOT NULL,
  "creatorId" text NOT NULL,
  "identityKind" text NOT NULL,
  "identityValue" text NOT NULL,
  "lifecycle" text NOT NULL DEFAULT '',
  "canonicalEventId" text NOT NULL,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CreatorSubscriptionIdentity_creator_fkey" FOREIGN KEY ("agencyId","creatorId") REFERENCES "CreatorAccount"("agencyId",id) ON DELETE CASCADE,
  CONSTRAINT "CreatorSubscriptionIdentity_event_fkey" FOREIGN KEY ("creatorId","canonicalEventId") REFERENCES "CreatorSubscriptionEvent"("creatorId",id) ON DELETE CASCADE,
  CONSTRAINT "CreatorSubscriptionIdentity_explicit_kind" CHECK ("identityKind" IN ('NOTIFICATION','TRANSACTION','EXTERNAL_EVENT')),
  CONSTRAINT "CreatorSubscriptionIdentity_scope_key" UNIQUE ("creatorId","identityKind","identityValue",lifecycle)
);
CREATE INDEX "CreatorSubscriptionIdentity_event_idx" ON "CreatorSubscriptionIdentity"("creatorId","canonicalEventId");
CREATE TABLE "CreatorSubscriptionObservation" (
  id text PRIMARY KEY,
  "agencyId" text NOT NULL,
  "creatorId" text NOT NULL,
  "canonicalEventId" text,
  "observationKey" text NOT NULL,
  "identityKey" text NOT NULL,
  "amountCents" integer,
  currency text,
  "eventType" text,
  "providerRevision" jsonb,
  evidence jsonb NOT NULL,
  outcome text NOT NULL,
  "reasonCode" text,
  "canonicalAmountCents" integer,
  "moneyConflict" boolean NOT NULL DEFAULT false,
  "sourceJobId" text,
  "firstObservedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" timestamp(3),
  "resolvedByObservationId" text,
  CONSTRAINT "CreatorSubscriptionObservation_creator_fkey" FOREIGN KEY ("agencyId","creatorId") REFERENCES "CreatorAccount"("agencyId",id) ON DELETE CASCADE,
  CONSTRAINT "CreatorSubscriptionObservation_outcome_check" CHECK (outcome IN ('APPLIED','ENRICHED','DUPLICATE','CONFLICT_RETAINED','REJECTED')),
  CONSTRAINT "CreatorSubscriptionObservation_identity_key" UNIQUE ("creatorId","observationKey")
);
CREATE INDEX "CreatorSubscriptionObservation_conflict_idx" ON "CreatorSubscriptionObservation"("creatorId","canonicalEventId","resolvedAt") WHERE outcome='CONFLICT_RETAINED';
CREATE INDEX "CreatorSubscriptionObservation_provider_watermark_idx"
  ON "CreatorSubscriptionObservation"("creatorId","canonicalEventId")
  WHERE outcome IN ('APPLIED','ENRICHED');
CREATE INDEX "CreatorSubscriptionEvent_money_conflict_idx" ON "CreatorSubscriptionEvent"("agencyId","creatorId","occurredAt",id) WHERE "moneyConflict";
UPDATE "CreatorSubscriptionEvent" SET
 "stableIdentityKind"=CASE WHEN "externalNotificationId" IS NOT NULL THEN 'NOTIFICATION' WHEN "externalTransactionId" IS NOT NULL THEN 'TRANSACTION' ELSE 'LEGACY_ROW' END,
 "stableIdentityValue"=COALESCE("externalNotificationId","externalTransactionId",id),
 "stableIdentityLifecycle"=CASE WHEN "externalNotificationId" IS NOT NULL THEN '' WHEN "eventType" IN ('SUBSCRIBED_FREE','SUBSCRIBED_PAID','SUBSCRIBED_UNKNOWN') THEN 'START' ELSE "eventType"::text END;
INSERT INTO "CreatorSubscriptionIdentity"(id,"agencyId","creatorId","identityKind","identityValue",lifecycle,"canonicalEventId")
 SELECT 'n:'||id,"agencyId","creatorId",'NOTIFICATION',"externalNotificationId",'',id FROM "CreatorSubscriptionEvent" WHERE "externalNotificationId" IS NOT NULL;
WITH candidates AS (
 SELECT *,CASE WHEN "eventType" IN ('SUBSCRIBED_FREE','SUBSCRIBED_PAID','SUBSCRIBED_UNKNOWN') THEN 'START' ELSE "eventType"::text END family,
 count(*) OVER (PARTITION BY "creatorId","externalTransactionId",CASE WHEN "eventType" IN ('SUBSCRIBED_FREE','SUBSCRIBED_PAID','SUBSCRIBED_UNKNOWN') THEN 'START' ELSE "eventType"::text END) n
 FROM "CreatorSubscriptionEvent" WHERE "externalTransactionId" IS NOT NULL)
INSERT INTO "CreatorSubscriptionIdentity"(id,"agencyId","creatorId","identityKind","identityValue",lifecycle,"canonicalEventId")
 SELECT 't:'||id,"agencyId","creatorId",'TRANSACTION',"externalTransactionId",family,id FROM candidates WHERE n=1;
WITH ambiguous AS (
 SELECT "creatorId","externalTransactionId",CASE WHEN "eventType" IN ('SUBSCRIBED_FREE','SUBSCRIBED_PAID','SUBSCRIBED_UNKNOWN') THEN 'START' ELSE "eventType"::text END family
 FROM "CreatorSubscriptionEvent" WHERE "externalTransactionId" IS NOT NULL GROUP BY 1,2,3 HAVING count(*)>1)
UPDATE "CreatorSubscriptionEvent" e SET "moneyConflict"=true,"moneyConflictAt"=CURRENT_TIMESTAMP
 FROM ambiguous a WHERE e."creatorId"=a."creatorId" AND e."externalTransactionId"=a."externalTransactionId"
 AND (CASE WHEN e."eventType" IN ('SUBSCRIBED_FREE','SUBSCRIBED_PAID','SUBSCRIBED_UNKNOWN') THEN 'START' ELSE e."eventType"::text END)=a.family;
INSERT INTO "CreatorSubscriptionObservation"(id,"agencyId","creatorId","canonicalEventId","observationKey","identityKey","amountCents",currency,"eventType",evidence,outcome,"reasonCode","canonicalAmountCents","moneyConflict")
 SELECT 'legacy:'||id,"agencyId","creatorId",id,'legacy:'||id,'legacy:'||id,"observedPriceCents",currency,"eventType"::text,
 jsonb_build_object('migration','subscription_money_authority_v1','legacyEventFingerprint',"eventFingerprint",'legacySourceUpdatedAt',"sourceUpdatedAt"),
 CASE WHEN "moneyConflict" THEN 'CONFLICT_RETAINED' ELSE 'DUPLICATE' END,
 CASE WHEN "moneyConflict" THEN 'LEGACY_SUBSCRIPTION_IDENTITY_AMBIGUOUS' ELSE 'LEGACY_CANONICAL_RETAINED' END,"observedPriceCents","moneyConflict"
 FROM "CreatorSubscriptionEvent";
