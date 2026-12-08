-- An UNKNOWN is a possible physical send, not a failed send. Its original
-- upper-bound start time survives closure of the logical delivery.
CREATE TABLE "AutomationBumpPotentialEffect" (
  "deliveryId" TEXT NOT NULL,
  "writeCommitRevision" INTEGER NOT NULL CHECK ("writeCommitRevision" > 0),
  "agencyId" TEXT NOT NULL,
  "creatorId" TEXT NOT NULL,
  "fanId" TEXT NOT NULL,
  "templateId" TEXT,
  "anchorAt" TIMESTAMP(3) NOT NULL,
  "anchorSource" TEXT NOT NULL CHECK ("anchorSource" IN ('GRANT_VALID_UNTIL','LEGACY_FIRST_UNKNOWN')),
  "holdUntil" TIMESTAMP(3) NOT NULL,
  "templateHoldUntil" TIMESTAMP(3) NOT NULL,
  "resolution" TEXT CHECK ("resolution" IN ('PROVEN_SUCCESS','PROVEN_NO_EFFECT')),
  "resolvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("deliveryId","writeCommitRevision"),
  CHECK ("holdUntil" >= "anchorAt" AND "templateHoldUntil" >= "anchorAt"),
  CHECK (("resolution" IS NULL) = ("resolvedAt" IS NULL))
);
CREATE INDEX "AutomationBumpPotentialEffect_fan_idx" ON "AutomationBumpPotentialEffect" ("agencyId","creatorId","fanId") WHERE "resolution" IS NULL;
CREATE INDEX "AutomationBumpPotentialEffect_cleanup_idx" ON "AutomationBumpPotentialEffect" ((GREATEST("holdUntil","templateHoldUntil",COALESCE("resolvedAt","anchorAt"))));
CREATE FUNCTION enforce_bump_potential_effect_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW."deliveryId",NEW."writeCommitRevision",NEW."agencyId",NEW."creatorId",NEW."fanId",NEW."templateId",NEW."anchorAt",NEW."anchorSource",NEW."createdAt")
    IS DISTINCT FROM ROW(OLD."deliveryId",OLD."writeCommitRevision",OLD."agencyId",OLD."creatorId",OLD."fanId",OLD."templateId",OLD."anchorAt",OLD."anchorSource",OLD."createdAt")
    OR NEW."holdUntil" < OLD."holdUntil" OR NEW."templateHoldUntil" < OLD."templateHoldUntil"
    OR (OLD."resolution" IS NOT NULL AND ROW(NEW."resolution",NEW."resolvedAt") IS DISTINCT FROM ROW(OLD."resolution",OLD."resolvedAt")) THEN
    RAISE EXCEPTION 'BUMP_POTENTIAL_EFFECT_IMMUTABLE';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "AutomationBumpPotentialEffect_identity_guard" BEFORE UPDATE ON "AutomationBumpPotentialEffect" FOR EACH ROW EXECUTE FUNCTION enforce_bump_potential_effect_identity();
