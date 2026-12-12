-- No scan, index build or repair of historical rows on the install path.
BEGIN;
SET LOCAL lock_timeout = '2s';

CREATE FUNCTION public.custom_price_publish_source_work()
RETURNS trigger LANGUAGE plpgsql AS $body$
DECLARE s record;
BEGIN
  IF NEW."type" = 'CONTENT' AND NEW."status" = 'PENDING'
     AND NEW."fanDeliveredAt" IS NULL AND NEW."priceCents" IS DISTINCT FROM OLD."priceCents" THEN
    -- The existing trigger on CustomContentSubmission already covers changes
    -- in binding, media, source, review and disposition. Reuse its queue key.
    FOR s IN
      SELECT "id", "telegramSourceAccountId" FROM "CustomContentSubmission"
      WHERE "customOrderId" = NEW."id" AND "agencyId" = NEW."agencyId"
        AND "creatorId" = NEW."creatorId" AND "pipelineDisposition" = 'ACTIVE'
      ORDER BY "id"
    LOOP
      PERFORM "phase2_publish_domain_work"(
        NEW."agencyId",'CUSTOM_SOURCE_PIPELINE','CustomContentSubmission',s."id",
        NEW."creatorId",NEW."creatorId",s."telegramSourceAccountId",NULL,NULL,0,CURRENT_TIMESTAMP
      );
    END LOOP;
  END IF;
  RETURN NEW;
END;
$body$;

CREATE FUNCTION public.inbound_review_publish_retry()
RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF NEW."decisionRevision" > OLD."decisionRevision"
     AND NEW."manualDecision" = 'RETRY_AFTER_REPAIR'
     AND NEW."projectionState" = 'PENDING' AND NEW."submissionId" IS NULL THEN
    PERFORM "phase2_publish_domain_work"(
      NEW."agencyId",'TELEGRAM_INBOUND_PROJECTION','TelegramInboundEvent',NEW."id",
      COALESCE(NEW."accountId",NEW."creatorId"),NEW."creatorId",NEW."accountId",NULL,NULL,0,CURRENT_TIMESTAMP
    );
  END IF;
  RETURN NEW;
END;
$body$;

-- PostgreSQL fast constant default. Take table locks only after defining the functions.
CREATE TRIGGER custom_price_publish_source_work AFTER UPDATE OF "priceCents" ON public."CustomOrder"
FOR EACH ROW EXECUTE FUNCTION public.custom_price_publish_source_work();
ALTER TABLE public."TelegramInboundEvent"
  ADD COLUMN "decisionRevision" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "manualDecision" TEXT,
  ADD COLUMN "manualDecisionReason" TEXT,
  ADD COLUMN "manualDecisionByMemberId" TEXT,
  ADD COLUMN "manualDecisionAt" TIMESTAMP(3);
CREATE TRIGGER inbound_review_publish_retry AFTER UPDATE OF "decisionRevision" ON public."TelegramInboundEvent"
FOR EACH ROW EXECUTE FUNCTION public.inbound_review_publish_retry();
COMMIT;
