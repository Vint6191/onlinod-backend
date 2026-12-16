-- A serializable writer may have taken its snapshot before waiting on the
-- per-catalog advisory lock. A conflicting write forces a complete retry.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
CREATE TABLE "VaultCatalogCommitFence" (
  "agencyId" text NOT NULL,
  "creatorId" text NOT NULL,
  revision bigint NOT NULL DEFAULT 1,
  PRIMARY KEY ("agencyId","creatorId"),
  FOREIGN KEY ("agencyId","creatorId") REFERENCES "CreatorAccount"("agencyId", id)
    ON DELETE CASCADE ON UPDATE CASCADE
);
COMMIT;
