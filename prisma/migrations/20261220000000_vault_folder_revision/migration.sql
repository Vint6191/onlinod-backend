-- NOD_276. Empty on upgrade. An absent counter is revision zero, never
-- evidence that a folder was scanned. No rewrite of the media catalog.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE "VaultFolderRevision" (
  "agencyId" text NOT NULL,
  "creatorId" text NOT NULL,
  "folderId" text NOT NULL,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  "updatedAt" timestamp(3) NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'UTC'),
  PRIMARY KEY ("agencyId","creatorId","folderId"),
  FOREIGN KEY ("agencyId","creatorId") REFERENCES "CreatorAccount"("agencyId",id)
    ON DELETE CASCADE ON UPDATE CASCADE
);

-- The same unique key arbitrates denial vs grant. A denial does not create a
-- fictitious physical attempt. A grant marker is committed with its attempt.
CREATE TABLE "CustomFolderDecision" (
  "agencyId" text NOT NULL REFERENCES "Agency"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "deviceId" text NOT NULL,
  "permissionRequestId" text NOT NULL,
  "creatorId" text NOT NULL,
  "actorUserId" text NOT NULL,
  "requestDigest" text NOT NULL,
  "denialReason" text,
  "decidedAt" timestamp(3) NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'UTC'),
  PRIMARY KEY ("agencyId","deviceId","permissionRequestId")
);

-- Invoke once for each distinct affected key, in stable order. A cascaded
-- creator removal must not attempt to reinsert its own child.
CREATE FUNCTION nod_vault_bump_folder(a text,c text,f text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO "VaultFolderRevision" ("agencyId","creatorId","folderId",revision)
    SELECT a,c,f,1 WHERE EXISTS (
      SELECT FROM "CreatorAccount" WHERE "agencyId"=a AND id=c
    )
    ON CONFLICT ("agencyId","creatorId","folderId") DO UPDATE SET
      revision="VaultFolderRevision".revision+1, "updatedAt"=clock_timestamp() AT TIME ZONE 'UTC'
$$;

-- A whole bulk scan increments once per affected scope per statement. A
-- physical deletion is handled by the R2 delta for keyset pagination.
CREATE FUNCTION nod_vault_assets_added_removed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k record;
BEGIN
  FOR k IN
    SELECT DISTINCT r."agencyId" AS a,r."creatorId" AS c,key.id AS f FROM changed_rows r
    CROSS JOIN LATERAL (
      SELECT 'all' AS id
      UNION ALL SELECT ':unsorted' WHERE TG_OP='INSERT'
      UNION ALL SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(r."folderIds")='array' THEN r."folderIds" ELSE '[]'::jsonb END)
    ) key
    WHERE r."catalogActive" AND key.id IS NOT NULL
    ORDER BY 1,2,3
  LOOP
    PERFORM nod_vault_bump_folder(k.a,k.c,k.f);
  END LOOP;
  RETURN NULL;
END $$;

CREATE FUNCTION nod_vault_assets_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k record;
BEGIN
  FOR k IN
    WITH delta AS (
      SELECT n."agencyId" AS a,n."creatorId" AS c,
        CASE WHEN o."catalogActive" AND jsonb_typeof(o."folderIds")='array' THEN o."folderIds" ELSE '[]'::jsonb END AS prior,
        CASE WHEN n."catalogActive" AND jsonb_typeof(n."folderIds")='array' THEN n."folderIds" ELSE '[]'::jsonb END AS fresh,
        (o."catalogActive",o."catalogGeneration",o."mediaId") IS DISTINCT FROM
          (n."catalogActive",n."catalogGeneration",n."mediaId") AS catalog_changed,
        o."folderMembershipKnown" IS DISTINCT FROM n."folderMembershipKnown" AS knowledge_changed
      FROM prior_rows o JOIN new_rows n USING (id)
      WHERE (o."catalogActive" OR n."catalogActive") AND
        (o."catalogActive",o."catalogGeneration",o."folderIds",o."folderMembershipKnown",o."sortingStatus",o."lastSeenAt",o."mediaType",o."mediaId")
          IS DISTINCT FROM
        (n."catalogActive",n."catalogGeneration",n."folderIds",n."folderMembershipKnown",n."sortingStatus",n."lastSeenAt",n."mediaType",n."mediaId")
    )
    SELECT DISTINCT d.a,d.c,key.id AS f FROM delta d
    CROSS JOIN LATERAL (
      SELECT ':unsorted' AS id
      UNION ALL SELECT 'all' WHERE d.catalog_changed
      UNION ALL SELECT value FROM jsonb_array_elements_text(d.prior || d.fresh)
        WHERE d.catalog_changed OR d.knowledge_changed OR (d.prior ? value) <> (d.fresh ? value)
    ) key
    WHERE key.id IS NOT NULL
    ORDER BY 1,2,3
  LOOP
    PERFORM nod_vault_bump_folder(k.a,k.c,k.f);
  END LOOP;
  RETURN NULL;
END $$;

CREATE TRIGGER nod_vault_asset_insert AFTER INSERT ON "CreatorMediaAsset"
  REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION nod_vault_assets_added_removed();
CREATE TRIGGER nod_vault_asset_delete AFTER DELETE ON "CreatorMediaAsset"
  REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION nod_vault_assets_added_removed();
CREATE TRIGGER nod_vault_asset_update AFTER UPDATE ON "CreatorMediaAsset"
  REFERENCING OLD TABLE AS prior_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION nod_vault_assets_changed();

-- Pair admission changes the fence before a provider mutation, even when
-- its later readback restores the same set of media IDs (ABA).
CREATE FUNCTION nod_vault_pair_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k record;
BEGIN
  FOR k IN SELECT DISTINCT "agencyId" AS a,"creatorId" AS c,"folderId" AS f
    FROM changed_rows WHERE revision > 0 OR "activeIntentId" IS NOT NULL ORDER BY 1,2,3
  LOOP
    PERFORM nod_vault_bump_folder(k.a,k.c,k.f);
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER nod_vault_pair_insert AFTER INSERT ON "VaultFolderPair"
  REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION nod_vault_pair_changed();
CREATE TRIGGER nod_vault_pair_update AFTER UPDATE ON "VaultFolderPair"
  REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION nod_vault_pair_changed();
CREATE TRIGGER nod_vault_pair_delete AFTER DELETE ON "VaultFolderPair"
  REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION nod_vault_pair_changed();
COMMIT;
