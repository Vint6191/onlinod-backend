BEGIN;
SET LOCAL lock_timeout = '3s';

-- PostgreSQL installs this constant default without rewriting the demand table.
ALTER TABLE "CreatorFanRefreshDemand" ADD COLUMN "repairRevision" integer NOT NULL DEFAULT 1;
CREATE TABLE "FanRefreshRepairState" (
  "creatorId" text PRIMARY KEY REFERENCES "CreatorAccount"(id) ON DELETE CASCADE,
  revision bigint NOT NULL DEFAULT 0
);

CREATE FUNCTION fan_repair_row_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."repairRevision" := OLD."repairRevision";
  IF NEW IS DISTINCT FROM OLD THEN
    NEW."repairRevision" := OLD."repairRevision" + 1;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fan_repair_row BEFORE UPDATE ON "CreatorFanRefreshDemand"
  FOR EACH ROW EXECUTE FUNCTION fan_repair_row_version();

-- One counter increment per affected owner per statement. A physical delete
-- of the creator must never recreate its counter while cascading to demands.
CREATE FUNCTION fan_repair_composition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO "FanRefreshRepairState" ("creatorId",revision)
    SELECT DISTINCT d."creatorId",1 FROM prior_rows d
      JOIN "CreatorAccount" c ON c.id=d."creatorId" ORDER BY 1
    ON CONFLICT ("creatorId") DO UPDATE SET revision="FanRefreshRepairState".revision+1;
  ELSIF TG_OP = 'UPDATE' THEN
    INSERT INTO "FanRefreshRepairState" ("creatorId",revision)
    SELECT DISTINCT owners.owner,1
    FROM prior_rows a FULL JOIN new_rows b ON b.id=a.id
    CROSS JOIN LATERAL (VALUES (a."creatorId"),(b."creatorId")) AS owners(owner)
    WHERE owners.owner IS NOT NULL AND b."repairRevision" IS DISTINCT FROM a."repairRevision"
      AND (a.id IS NULL OR b.id IS NULL OR a.status='FAILED' OR b.status='FAILED'
        OR a."requestedRevision"<>b."requestedRevision" OR a."creatorId"<>b."creatorId"
        OR a."activeRefreshRevision" IS DISTINCT FROM b."activeRefreshRevision"
        OR a."activeRefreshJobId" IS DISTINCT FROM b."activeRefreshJobId"
        OR a."retryAttempts"<>b."retryAttempts" OR a."quarantinedAt" IS DISTINCT FROM b."quarantinedAt"
        OR a.status='CANCELLED' OR b.status='CANCELLED')
    ORDER BY 1
    ON CONFLICT ("creatorId") DO UPDATE SET revision="FanRefreshRepairState".revision+1;
  ELSE
    INSERT INTO "FanRefreshRepairState" ("creatorId",revision)
    SELECT DISTINCT "creatorId",1 FROM new_rows WHERE status='FAILED' ORDER BY 1
    ON CONFLICT ("creatorId") DO UPDATE SET revision="FanRefreshRepairState".revision+1;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER fan_repair_insert AFTER INSERT ON "CreatorFanRefreshDemand"
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION fan_repair_composition();
CREATE TRIGGER fan_repair_delete AFTER DELETE ON "CreatorFanRefreshDemand"
  REFERENCING OLD TABLE AS prior_rows FOR EACH STATEMENT EXECUTE FUNCTION fan_repair_composition();
CREATE TRIGGER fan_repair_update AFTER UPDATE ON "CreatorFanRefreshDemand"
  REFERENCING OLD TABLE AS prior_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION fan_repair_composition();

CREATE FUNCTION fan_repair_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "FanRefreshRepairState" ("creatorId",revision) VALUES (NEW.id,1)
  ON CONFLICT ("creatorId") DO UPDATE SET revision="FanRefreshRepairState".revision+1;
  RETURN NULL;
END $$;
CREATE TRIGGER fan_repair_lifecycle AFTER UPDATE OF "deletedAt" ON "CreatorAccount"
  FOR EACH ROW WHEN (OLD."deletedAt" IS DISTINCT FROM NEW."deletedAt")
  EXECUTE FUNCTION fan_repair_lifecycle();

CREATE TABLE "FanRelationshipRecheck" (
  "deliveryId" text PRIMARY KEY REFERENCES "AutomationDelivery"(id) ON DELETE CASCADE,
  "agencyId" text NOT NULL, "creatorId" text NOT NULL, "fanId" text NOT NULL,
  "generation" integer NOT NULL, "jobId" text, "status" text NOT NULL DEFAULT 'READY',
  "reads" integer NOT NULL DEFAULT 0 CHECK ("reads" BETWEEN 0 AND 4),
  "nextRunAt" timestamptz DEFAULT CURRENT_TIMESTAMP, "lastCode" text
);
CREATE INDEX "FanRelationshipRecheck_due_idx" ON "FanRelationshipRecheck" ("nextRunAt","deliveryId")
  WHERE "nextRunAt" IS NOT NULL;
COMMIT;
