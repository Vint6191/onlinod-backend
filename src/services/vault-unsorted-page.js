"use strict";
const { mediaOffset, readMediaSnapshot } = require("./media-read-page");

// VC-04. A deletion removes the asset in the same commit as its R2 fence.
// Only a later, admitted catalog publication can make that ID active again.
// Do not anti-join every historical deletion or treat a usage placeholder as live.
const unsorted = `"sortingStatus"='UNSORTED' AND "folderMembershipKnown" IS DISTINCT FROM false
  AND "folderIds"='[]'::jsonb`;
const sorted = `"sortingStatus"='SORTED' AND "folderMembershipKnown" IS DISTINCT FROM false
  AND jsonb_typeof("folderIds")='array' AND "folderIds"<>'[]'::jsonb`;
const active = `"agencyId"=$1::text AND "creatorId"=$2::text AND "catalogActive"`;
const totals = `COUNT(*)::integer AS "itemsCount",
  COUNT(*) FILTER (WHERE ${unsorted})::integer AS "unsortedCount",
  COUNT(*) FILTER (WHERE ${sorted})::integer AS "sortedCount"`;

const revisions = `, COALESCE((SELECT revision FROM "VaultFolderRevision"
  WHERE "agencyId"=$1::text AND "creatorId"=$2::text AND "folderId"=':unsorted'),0)::text AS "orderRevision",
  COALESCE((SELECT MAX(revision) FROM "VaultAssetDeletion"
    WHERE "agencyId"=$1::text AND "creatorId"=$2::text),0)::text AS "deletionRevision"`;

async function liveCounts(db, agencyId, creatorId, includeRevisions = false) {
  const [counts] = await db.$queryRawUnsafe(`SELECT ${totals}${includeRevisions ? revisions : ""}
    FROM "CreatorMediaAsset" WHERE ${active}`, agencyId, creatorId);
  return counts;
}

const MAX_REMOVALS = 500;
const ORDER = "lastSeenAt:desc,mediaId:desc";
function invalidCursor() {
  throw Object.assign(new Error("Некорректное продолжение списка Unsorted."), { status: 400, code: "VAULT_UNSORTED_CURSOR_INVALID" });
}
function reload() {
  throw Object.assign(new Error("Состав Unsorted изменился. Обновите список."), { status: 409, code: "VAULT_UNSORTED_RELOAD_REQUIRED" });
}
function cursorData(cursor, binding) {
  if (cursor == null) return null;
  let key;
  try {
    if (typeof cursor !== "string" || cursor.length > 4096 || !/^[\w-]+$/.test(cursor)) invalidCursor();
    key = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch { invalidCursor(); }
  const revision = n => typeof n === "string" && /^(0|[1-9]\d{0,18})$/.test(n) && BigInt(n) <= 9223372036854775807n;
  if (!Array.isArray(key) || key.length !== binding.length + 4 || binding.some((field, i) => field !== key[i])) invalidCursor();
  const [generation, deletion, at, id] = key.slice(binding.length);
  if (!revision(generation) || !revision(deletion) || typeof at !== "string" ||
      !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at ||
      typeof id !== "string" || !id.trim() || id.length > 240 || id.includes("\0")) invalidCursor();
  return { generation, deletion, at, id };
}

// The two revision streams are deliberately independent. Removing a row never
// moves a remaining key. Publication, reactivation or a move can reorder the
// client's already displayed prefix and must trigger a bounded head reload.
async function readUnsortedPage(db, { agencyId, creatorId, mediaType, readVersion, cursor, offset, limit }) {
  const keyed = readVersion === 2;
  if ((!keyed && readVersion !== 1) || (keyed ? offset !== undefined : cursor !== undefined)) invalidCursor();
  const scope = [agencyId, creatorId];
  const binding = [2, ...scope, mediaType, ORDER];
  const key = cursorData(cursor, binding);
  const skip = keyed ? 0 : mediaOffset(offset);
  return readMediaSnapshot(db, async tx => {
    const [counts] = await tx.$queryRawUnsafe(`SELECT ${totals},
        COUNT(*) FILTER (WHERE ${unsorted} AND ($3::text IS NULL OR "mediaType"=$3::text))::integer AS total${keyed ? revisions : ""}
      FROM "CreatorMediaAsset" WHERE ${active}`, ...scope, mediaType);
    const { orderRevision: generation, deletionRevision: deletion } = counts;
    let removedMediaIds = [];
    if (keyed) {
      if (key && (key.generation !== generation || BigInt(key.deletion) > BigInt(deletion))) reload();
      if (key && deletion !== key.deletion) {
        const changes = await tx.$queryRawUnsafe(`SELECT "mediaId" FROM "VaultAssetDeletion"
          WHERE "agencyId"=$1::text AND "creatorId"=$2::text AND revision>$3::bigint
          ORDER BY revision DESC,"mediaId" DESC LIMIT $4::integer`, ...scope, key.deletion, MAX_REMOVALS + 1);
        if (changes.length > MAX_REMOVALS) reload();
        removedMediaIds = changes.map(row => row.mediaId);
      }
    }
    // Timestamp(3) in Core. Use the key from the page, including when its
    // original row no longer exists. Every interpolated fragment is static.
    const continuation = key ? `AND ("lastSeenAt","mediaId") < (($5::timestamptz AT TIME ZONE 'UTC'),$6::text)` : "";
    const paging = keyed ? "LIMIT $4::integer" : "LIMIT $4::integer OFFSET $5::bigint";
    const args = keyed ? (key ? [key.at, key.id] : []) : [skip];
    const rows = await tx.$queryRawUnsafe(`SELECT "mediaId","mediaType","durationSec","thumbUrl","previewUrl","fullUrl","folderIds","lastSeenAt"
      FROM "CreatorMediaAsset" WHERE ${active} AND ${unsorted} AND ($3::text IS NULL OR "mediaType"=$3::text)
      ${continuation} ORDER BY "lastSeenAt" DESC,"mediaId" DESC ${paging}`,
      ...scope, mediaType, keyed ? limit + 1 : limit, ...args);
    if (!keyed) {
      const nextOffset = skip + rows.length;
      return { ...counts, rows, offset: skip, nextOffset, hasMore: nextOffset < counts.total };
    }
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    const last = rows.at(-1);
    const nextCursor = hasMore ? Buffer.from(JSON.stringify([
      ...binding, generation, deletion, last.lastSeenAt.toISOString(), last.mediaId,
    ])).toString("base64url") : null;
    return { ...counts, rows, readVersion: 2, removedMediaIds, nextCursor, hasMore };
  });
}
module.exports = { unsorted, sorted, totals, liveCounts, readUnsortedPage };
