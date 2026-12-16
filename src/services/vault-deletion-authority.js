"use strict";

// Serializable management commands may wait on an advisory lock after
// their snapshot is fixed. Every catalog/usage writer advances this row
// before modifying data. PostgreSQL aborts a stale snapshot even if the ID
// did not exist yet. Use the same scope order in the page publication CTE.
const writerSQL = `INSERT INTO "VaultCatalogCommitFence" ("agencyId","creatorId")
  SELECT $1::text,$2::text WHERE EXISTS (SELECT 1 FROM "CreatorAccount"
    WHERE "agencyId"=$1::text AND id=$2::text)
  ON CONFLICT ("agencyId","creatorId") DO UPDATE SET revision="VaultCatalogCommitFence".revision+1`;
async function touchCatalogWriter(tx, { agencyId, creatorId }) {
  await tx.$executeRawUnsafe(writerSQL, agencyId, creatorId);
}

// All writers, including job admission, take lockCatalog first. Fences have
// no TTL and only move forward. The first entry of the descending index is
// therefore also the scope counter, even when deleting the same ID twice.
// Keep bigint as decimal text in JobInstance.params and across the API.
async function deletionRevision(tx, { agencyId, creatorId }) {
  const [row] = await tx.$queryRawUnsafe(`SELECT COALESCE(MAX(revision), 0)::text AS revision
    FROM "VaultAssetDeletion" WHERE "agencyId"=$1::text AND "creatorId"=$2::text`, agencyId, creatorId);
  return row?.revision || "0";
}

async function deletedMediaIds(tx, { agencyId, creatorId, params }, ids) {
  if (!ids.length) return new Set();
  const marker = params?.deletionRevision;
  const revision = typeof marker === "string" && /^\d{1,19}$/.test(marker) ? marker : "0";
  const rows = await tx.$queryRawUnsafe(`SELECT "mediaId" FROM "VaultAssetDeletion"
    WHERE "agencyId"=$1::text AND "creatorId"=$2::text AND "mediaId"=ANY($3::text[]) AND revision>$4::bigint`,
    agencyId, creatorId, ids, revision);
  return new Set(rows.map(row => row.mediaId));
}

// Called under catalog -> usage locks after live Custom validation. Retain
// staging rows (the publisher validates their count before applying fences)
// and immutable attempts and receipts. No raw media or provider URLs here.
async function recordDeletion(tx, scope, ids) {
  const args = [scope.agencyId, scope.creatorId, ids];
  const next = (BigInt(await deletionRevision(tx, scope)) + 1n).toString();
  await tx.$executeRawUnsafe(`INSERT INTO "VaultAssetDeletion"
      ("agencyId","creatorId","mediaId",revision,"deletedAt")
    SELECT $1::text,$2::text,id,$4::bigint,statement_timestamp() AT TIME ZONE 'UTC'
    FROM unnest($3::text[]) AS media(id) ORDER BY id
    ON CONFLICT ("agencyId","creatorId","mediaId") DO UPDATE
    SET revision=EXCLUDED.revision, "deletedAt"=EXCLUDED."deletedAt"`, ...args, next);

  await tx.$executeRawUnsafe(`UPDATE "VaultFolderPair" SET revision=revision+1, present=NULL,
      "activeIntentId"=NULL, "updatedAt"=statement_timestamp() AT TIME ZONE 'UTC'
    WHERE "agencyId"=$1::text AND "creatorId"=$2::text AND "mediaId"=ANY($3::text[])`, ...args);

  // Count against the same post-delete scope. A stale snapshot may predate
  // other folder mutations, so subtracting a delta from it is insufficient.
  await tx.$executeRawUnsafe(`UPDATE "VaultUnsortedSnapshot"
    SET payload=jsonb_set(payload,'{scan}',COALESCE(payload->'scan','{}'::jsonb)
          || '{"catalogVerified":false,"warning":"VAULT_CATALOG_CHANGED_AFTER_DELETE"}'::jsonb),
        "itemsCount"=kept.items, "unsortedCount"=kept.unsorted, "sortedCount"=kept.sorted,
        "updatedAt"=statement_timestamp() AT TIME ZONE 'UTC'
    FROM (SELECT COUNT(*)::integer AS items,
        COUNT(*) FILTER (WHERE "sortingStatus"='UNSORTED' AND "folderMembershipKnown" IS DISTINCT FROM false)::integer AS unsorted,
        COUNT(*) FILTER (WHERE "sortingStatus"='SORTED')::integer AS sorted
      FROM "CreatorMediaAsset" WHERE "agencyId"=$1::text AND "creatorId"=$2::text
        AND "catalogActive" AND NOT ("mediaId"=ANY($3::text[]))) kept
    WHERE "agencyId"=$1::text AND "creatorId"=$2::text`, ...args);

  // A delivery begun before fact removal may already have sent this ID.
  // Require the affected sources to re-submit from page one. Unrelated
  // dialogs keep their evidence. The same transaction removes the facts.
  await tx.$executeRawUnsafe(`UPDATE "CreatorMediaUsageSourceState" s
    SET coverage=(s.coverage - 'fullCoverage' - 'completedAt')
        || jsonb_build_object('runs', '[]'::jsonb, 'latest',
          CASE WHEN jsonb_typeof(s.coverage->'latest')='object' THEN s.coverage->'latest' ELSE '{}'::jsonb END
          || '{"complete":false,"delivered":false,"reason":"VAULT_MEDIA_DELETED"}'::jsonb),
        "updatedAt"=statement_timestamp() AT TIME ZONE 'UTC'
    FROM (SELECT "sourceKey" FROM "CreatorMediaUsageFact"
      WHERE "agencyId"=$1::text AND "creatorId"=$2::text AND "mediaId"=ANY($3::text[])
      UNION SELECT "sourceKey" FROM "CreatorMediaUsageContribution"
      WHERE "agencyId"=$1::text AND "creatorId"=$2::text AND "mediaId"=ANY($3::text[])) f
    WHERE s."agencyId"=$1::text AND s."creatorId"=$2::text AND s."sourceKey"=f."sourceKey"
      AND jsonb_typeof(s.coverage)='object'`, ...args);
}

// Custom submissions are admitted once. Their immutable server createdAt
// (not receivedAt or the latest settlement time) predates all their retries.
// A tie at timestamp(3) precision gives no proof of a newer submission.
async function requireCurrentSubmission(tx, { agencyId, creatorId, submissionId, mediaIds }) {
  await touchCatalogWriter(tx, { agencyId, creatorId });
  const [conflict] = await tx.$queryRawUnsafe(`SELECT 1 FROM "VaultAssetDeletion" d
    WHERE d."agencyId"=$1::text AND d."creatorId"=$2::text AND d."mediaId"=ANY($3::text[])
      AND NOT EXISTS (SELECT 1 FROM "CustomContentSubmission" s
        WHERE s."agencyId"=d."agencyId" AND s."creatorId"=d."creatorId" AND s.id=$4::text
          AND s."createdAt">d."deletedAt") LIMIT 1`, agencyId, creatorId, mediaIds, submissionId);
  if (conflict) throw Object.assign(new Error("Media deleted after this submission was admitted"),
    { code: "CUSTOM_CONTENT_LIBRARY_ASSET_DELETED", status: 409 });
}

module.exports = { writerSQL, touchCatalogWriter, deletionRevision, deletedMediaIds, recordDeletion, requireCurrentSubmission };
