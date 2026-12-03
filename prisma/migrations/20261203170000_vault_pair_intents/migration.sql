-- Additive only. Empty authority tables; no scan/backfill or rewrite of media.
CREATE TABLE "VaultFolderPair" (
 "agencyId" text NOT NULL, "creatorId" text NOT NULL, "mediaId" text NOT NULL, "folderId" text NOT NULL,
 revision integer NOT NULL DEFAULT 0 CHECK(revision>=0), present boolean, "activeIntentId" text,
 "updatedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY("agencyId","creatorId","mediaId","folderId")
);
CREATE TABLE "VaultFolderIntent" (
 "agencyId" text NOT NULL, "creatorId" text NOT NULL, "intentId" text NOT NULL, "folderId" text NOT NULL,
 action text NOT NULL CHECK(action IN ('add','remove')), "deviceId" text NOT NULL, "userId" text NOT NULL,
 "submissionId" text, "gatePermitId" text NOT NULL UNIQUE, "requestDigest" text NOT NULL, expected jsonb NOT NULL,
 "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY("agencyId","creatorId","intentId")
);
CREATE TABLE "VaultFolderIntentPair" (
 "agencyId" text NOT NULL, "creatorId" text NOT NULL, "intentId" text NOT NULL, "mediaId" text NOT NULL,
 revision integer NOT NULL CHECK(revision>=0), state text NOT NULL CHECK(state IN ('UNKNOWN','BLOCKED','SUPERSEDED','APPLIED','UNUSED','RESOLVED')),
 "grantExpiresAt" timestamp(3), receipt jsonb, acknowledgement jsonb, resolution jsonb,
 "resolutionFence" text, "resolutionFenceAt" timestamp(3), "updatedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY("agencyId","creatorId","intentId","mediaId"),
 FOREIGN KEY("agencyId","creatorId","intentId") REFERENCES "VaultFolderIntent"("agencyId","creatorId","intentId") ON DELETE RESTRICT
);
CREATE INDEX "VaultFolderPair_blocked_idx" ON "VaultFolderPair"("agencyId","creatorId","updatedAt") WHERE "activeIntentId" IS NOT NULL;
CREATE FUNCTION public.onlinod_vault_intent_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='VaultFolderIntent' AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'VAULT_INTENT_IMMUTABLE'; END IF;
 IF TG_TABLE_NAME='VaultFolderIntentPair' THEN
  IF (NEW."agencyId",NEW."creatorId",NEW."intentId",NEW."mediaId",NEW.revision,NEW."grantExpiresAt") IS DISTINCT FROM
     (OLD."agencyId",OLD."creatorId",OLD."intentId",OLD."mediaId",OLD.revision,OLD."grantExpiresAt") THEN RAISE EXCEPTION 'VAULT_ATTEMPT_IMMUTABLE'; END IF;
  IF OLD.receipt IS NOT NULL AND NEW.receipt IS DISTINCT FROM OLD.receipt THEN RAISE EXCEPTION 'VAULT_RECEIPT_IMMUTABLE'; END IF;
  IF OLD.acknowledgement IS NOT NULL AND NEW.acknowledgement IS DISTINCT FROM OLD.acknowledgement THEN RAISE EXCEPTION 'VAULT_ACK_IMMUTABLE'; END IF;
  IF OLD.resolution IS NOT NULL AND NEW.resolution IS DISTINCT FROM OLD.resolution THEN RAISE EXCEPTION 'VAULT_RESOLUTION_IMMUTABLE'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER onlinod_vault_intent_immutable BEFORE UPDATE ON "VaultFolderIntent" FOR EACH ROW EXECUTE FUNCTION public.onlinod_vault_intent_immutable();
CREATE TRIGGER onlinod_vault_pair_receipt_immutable BEFORE UPDATE ON "VaultFolderIntentPair" FOR EACH ROW EXECUTE FUNCTION public.onlinod_vault_intent_immutable();

-- Incomplete/unversioned catalog observations are candidates, never proof that
-- may erase an acknowledged pair. Keep a visible, pair-scoped readback task.
CREATE TABLE "VaultFolderObservation" (
 "agencyId" text NOT NULL,"creatorId" text NOT NULL,"mediaId" text NOT NULL,"folderId" text NOT NULL,
 revision integer NOT NULL,"observedPresent" boolean NOT NULL,"observedJobId" text NOT NULL,
 "observedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "resolutionFence" text,"resolutionFenceAt" timestamp(3),resolution jsonb,
 PRIMARY KEY("agencyId","creatorId","mediaId","folderId",revision)
);
CREATE INDEX "VaultFolderObservation_pending_idx" ON "VaultFolderObservation"("agencyId","creatorId","observedAt") WHERE resolution IS NULL;
-- VOLATILE reads the committed head after waiting on an asset row, without
-- acquiring a reverse asset->head lock. Pair owners set head before projection.
CREATE FUNCTION public.onlinod_vault_folder_projection() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$
DECLARE pair record; folders jsonb; managed boolean := false; catalog_observation boolean := false;
BEGIN
 folders := COALESCE(NEW."folderIds",'[]'::jsonb);
 catalog_observation := NEW."lastSeenJobId" IS NOT NULL AND (TG_OP='INSERT' OR NEW."lastSeenJobId" IS DISTINCT FROM OLD."lastSeenJobId");
 FOR pair IN SELECT "folderId",present,revision,"activeIntentId" FROM "VaultFolderPair" WHERE "agencyId"=NEW."agencyId" AND "creatorId"=NEW."creatorId" AND "mediaId"=NEW."mediaId" AND present IS NOT NULL ORDER BY "folderId" LOOP
  managed := true;
  IF catalog_observation AND pair.present IS DISTINCT FROM (folders ? pair."folderId") THEN
   INSERT INTO "VaultFolderObservation"("agencyId","creatorId","mediaId","folderId",revision,"observedPresent","observedJobId")
   VALUES(NEW."agencyId",NEW."creatorId",NEW."mediaId",pair."folderId",pair.revision,folders ? pair."folderId",NEW."lastSeenJobId")
   ON CONFLICT DO NOTHING;
  END IF;
  IF pair.present THEN
   IF NOT (folders ? pair."folderId") THEN folders := folders || jsonb_build_array(pair."folderId"); END IF;
  ELSE folders := folders - pair."folderId"; END IF;
 END LOOP;
 IF managed THEN
  NEW."folderIds" := folders;
  NEW."sortingStatus" := CASE WHEN jsonb_array_length(folders)>0 THEN 'SORTED' ELSE 'UNSORTED' END;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER onlinod_vault_folder_projection BEFORE INSERT OR UPDATE OF "folderIds" ON "CreatorMediaAsset"
FOR EACH ROW EXECUTE FUNCTION public.onlinod_vault_folder_projection();

CREATE FUNCTION public.onlinod_vault_observation_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (NEW."agencyId",NEW."creatorId",NEW."mediaId",NEW."folderId",NEW.revision,NEW."observedPresent",NEW."observedJobId",NEW."observedAt") IS DISTINCT FROM
 (OLD."agencyId",OLD."creatorId",OLD."mediaId",OLD."folderId",OLD.revision,OLD."observedPresent",OLD."observedJobId",OLD."observedAt") THEN RAISE EXCEPTION 'VAULT_OBSERVATION_IMMUTABLE'; END IF;
 IF OLD.resolution IS NOT NULL AND NEW.resolution IS DISTINCT FROM OLD.resolution THEN RAISE EXCEPTION 'VAULT_RESOLUTION_IMMUTABLE'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER onlinod_vault_observation_immutable BEFORE UPDATE ON "VaultFolderObservation" FOR EACH ROW EXECUTE FUNCTION public.onlinod_vault_observation_immutable();
