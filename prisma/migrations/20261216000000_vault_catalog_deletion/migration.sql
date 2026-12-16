-- NOD_275. Legacy rows have no R2 evidence. No backfill.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE "CreatorMediaAsset"
  ADD COLUMN "catalogGeneration" text,
  ADD COLUMN "folderMembershipKnown" boolean;
ALTER TABLE "MediaLibraryScanItem" ADD COLUMN "presentFields" jsonb;
ALTER TABLE "DialogScanState" ADD COLUMN "dialogRetryState" jsonb;

-- One fence per explicitly removed media, independent of the asset lifetime.
CREATE TABLE "VaultAssetDeletion" (
  "agencyId" text NOT NULL,
  "creatorId" text NOT NULL,
  "mediaId" text NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  "deletedAt" timestamp(3) NOT NULL,
  PRIMARY KEY ("agencyId", "creatorId", "mediaId"),
  FOREIGN KEY ("agencyId", "creatorId") REFERENCES "CreatorAccount"("agencyId", id)
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "VaultAssetDeletion_revision_idx"
  ON "VaultAssetDeletion" ("agencyId", "creatorId", revision DESC);
COMMIT;
