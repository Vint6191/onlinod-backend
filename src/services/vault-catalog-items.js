"use strict";

// One mask per observation. Synthetic display values must not enter a merge.
// ".blocked" tags survive a checkpoint, so a later sparse duplicate cannot
// re-introduce one side of an unordered conflict.
const { randomUUID } = require("node:crypto");
const { validId, invalid } = require("./vault-page-authority");
const fields = ["mediaType","duration","thumbUrl","previewUrl","fullUrl","folderIds"];
const column = key => key === "duration" ? "durationSec" : key;
const has = (row, key) => row?.presentFields?.includes(key);

function normalize(item, custom) {
  if (!validId(item?.mediaId) || !Array.isArray(item.presentFields) ||
      item.presentFields.some(k => !fields.includes(k))) invalid("Invalid Vault item or presence mask");
  const row = { mediaId: item.mediaId, presentFields: [] };
  for (const key of new Set(item.presentFields)) {
    const value = item[key];
    if (key === "folderIds") {
      if (!Array.isArray(value) || value.some(id => !validId(id) || !custom.has(id)) || item.folderConflict) {
        row.presentFields.push("folderIds.blocked");
        continue;
      }
      row.folderIds = [...new Set(value)].sort();
    } else {
      if (key === "mediaType" ? !["photo","video","audio","gif"].includes(value) :
          key === "duration" ? !Number.isInteger(value) || value <= 0 || value > 86400 :
            typeof value !== "string" || !value.trim() || value.length > 4000) continue;
      row[column(key)] = value;
    }
    row.presentFields.push(key);
  }
  if (item.folderConflict && !has(row,"folderIds.blocked")) row.presentFields.push("folderIds.blocked");
  return row;
}

function merge(before, row) {
  const out = { mediaId: row.mediaId, presentFields: [] };
  for (const key of fields) {
    const col = column(key);
    if (has(row,key+".blocked") || has(before,key+".blocked") ||
        (has(row,key) && has(before,key) && JSON.stringify(row[col]) !== JSON.stringify(before[col]))) {
      out.presentFields.push(key+".blocked");
    } else if (has(row,key) || has(before,key)) {
      out.presentFields.push(key);
      out[col] = has(row,key) ? row[col] : before[col];
    }
  }
  return out;
}

function prepare(items, previous, cursor, job, now) {
  const prior = new Map(previous.map(row => [row.mediaId,row]));
  const byId = new Map();
  for (const item of items)
    byId.set(item.mediaId, merge(byId.get(item.mediaId) || prior.get(item.mediaId), item));
  const observedTypes = { ...cursor.observedTypes };
  const rows = [];
  for (const row of byId.values()) {
    const priorType = prior.get(row.mediaId)?.mediaType;
    if (has(prior.get(row.mediaId),"mediaType")) observedTypes[priorType]--;
    if (has(row,"mediaType")) observedTypes[row.mediaType] = (observedTypes[row.mediaType] || 0) + 1;
    // Signed links and optional durations may rotate without changing
    // source membership. Keep the old property but do not reject the set.
    if (has(row,"mediaType.blocked") || has(row,"folderIds.blocked")) cursor.sourceIncomplete = true;
    rows.push({
      id: randomUUID(), agencyId: job.agencyId, creatorId: job.creatorId, jobId: job.id,
      sortingStatus: has(row,"folderIds") ? (row.folderIds.length ? "SORTED" : "UNSORTED") : "UNKNOWN",
      mediaType: "unknown", durationSec: 0, thumbUrl: null, previewUrl: null, fullUrl: null, folderIds: [],
      seenAt: now, updatedAt: now, createdAt: now, ...row,
    });
  }
  cursor.observedTypes = observedTypes;
  return rows;
}

async function stage(db, rows) {
  if (!rows.length) return;
  if (!db.$executeRawUnsafe) {
    for (const row of rows) {
      const { id, createdAt, jobId, mediaId, ...update } = row;
      await db.mediaLibraryScanItem.upsert({ where: { jobId_mediaId: { jobId, mediaId } }, create: row, update });
    }
    return;
  }
  // All conflicts already merged from the locked owner's own staging rows.
  const params = [];
  const values = rows.map(row => {
    const n = params.length;
    params.push(row.id, row.agencyId, row.creatorId, row.mediaId, row.sortingStatus, row.mediaType, row.durationSec,
      row.thumbUrl,row.previewUrl,row.fullUrl,JSON.stringify(row.folderIds),row.seenAt,row.jobId,row.createdAt,row.updatedAt,
      JSON.stringify(row.presentFields));
    return "(" + ["text","text","text","text","text","text","integer","text","text","text","jsonb","timestamp","text","timestamp","timestamp","jsonb"]
      .map((type,i) => "$"+(n+i+1)+"::"+type).join(",") + ")";
  });
  await db.$executeRawUnsafe(`
    INSERT INTO "MediaLibraryScanItem" (
      id,"agencyId","creatorId","mediaId","sortingStatus","mediaType","durationSec","thumbUrl","previewUrl","fullUrl",
      "folderIds","seenAt","jobId","createdAt","updatedAt","presentFields"
    ) VALUES ${values.join(",")}
    ON CONFLICT ("jobId", "mediaId") DO UPDATE SET
      "sortingStatus"=EXCLUDED."sortingStatus", "mediaType"=EXCLUDED."mediaType", "durationSec"=EXCLUDED."durationSec",
      "thumbUrl"=EXCLUDED."thumbUrl", "previewUrl"=EXCLUDED."previewUrl", "fullUrl"=EXCLUDED."fullUrl",
      "folderIds"=EXCLUDED."folderIds", "seenAt"=EXCLUDED."seenAt", "updatedAt"=EXCLUDED."updatedAt",
      "presentFields"=EXCLUDED."presentFields"`, ...params);
}

async function portable(db, job, rows, full, startedAt) {
  const scope = { agencyId: job.agencyId, creatorId: job.creatorId };
  const existing = await db.creatorMediaAsset.findMany({ where: { ...scope, mediaId: { in: rows.map(r=>r.mediaId) } } });
  const prior = new Map(existing.map(row => [row.mediaId,row]));
  const ids = rows.map(row => row.mediaId);
  const removed = db.$queryRawUnsafe ? await require("./vault-deletion-authority").deletedMediaIds(db,job,ids)
    : new Set(db.vaultAssetDeletion ? (await db.vaultAssetDeletion.findMany({
      where: { ...scope, mediaId: { in: ids }, revision: { gt: BigInt(job.params.deletionRevision ?? "0") } },
      select: { mediaId: true },
    })).map(row => row.mediaId) : []);
  const applied = [];
  for (const row of rows) {
    const { mediaId } = row, old = prior.get(mediaId);
    if (removed.has(mediaId) || !Array.isArray(row.presentFields)) continue;
    const fresh = !old?.updatedAt || old.updatedAt < startedAt;
    const repeat = !full && old?.lastSeenAt && +old.updatedAt === +old.lastSeenAt && old.lastSeenAt >= startedAt;
    const data = { catalogActive: true, lastSeenAt: old?.lastSeenAt > row.seenAt ? old.lastSeenAt : row.seenAt,
      updatedAt: old?.updatedAt > row.updatedAt ? old.updatedAt : row.updatedAt,
      ...(full ? { catalogGeneration: job.params.catalogGeneration } : {}) };
    for (const field of fields) {
      if (field === "folderIds" || !has(row,field)) continue;
      const value = old?.[column(field)];
      const missing = field === "mediaType" ? value === "unknown" : field === "duration" ? value === 0 : value == null;
      if (fresh || (repeat && missing)) data[column(field)] = row[column(field)];
    }
    if ((fresh || (repeat && old.folderMembershipKnown === false)) && has(row,"folderIds")) {
      data.folderIds = row.folderIds;
      Object.assign(data,{ sortingStatus: row.sortingStatus, lastSeenJobId: job.id, folderMembershipKnown: true });
    } else if (!old?.catalogActive && !old?.folderIds?.length) {
      Object.assign(data,{ sortingStatus: "UNKNOWN", folderMembershipKnown: false });
    }
    await db.creatorMediaAsset.upsert({
      where: { creatorId_mediaId: { creatorId: job.creatorId, mediaId } },
      create: { ...scope, mediaId, firstSeenAt: row.seenAt, ...data }, update: data,
    });
    applied.push(mediaId);
  }
  return { count: applied.length, ids: applied };
}

// FROM the same relation for full and incremental. UPDATE existing rows first.
// No speculative INSERT of a synthetic empty membership, even before conflict
// detection (the managed-pair BEFORE INSERT trigger records observations).
async function publish(db, job, now, page = null) {
  const full = page === null;
  const { agencyId, creatorId, id: jobId } = job;
  const where = { agencyId, creatorId, jobId };
  const startedAt = new Date(job.params.catalogStartedAt || job.createdAt || now);
  let outcome;
  if (typeof db.$executeRawUnsafe === "function") {
    const params = [agencyId, creatorId, jobId, job.params.deletionRevision ?? "0", startedAt, now,
      full ? job.params.catalogGeneration : null];
    const source = full ? '"MediaLibraryScanItem" s' : `jsonb_to_recordset($8::jsonb) AS s(
      id text,"agencyId" text,"creatorId" text,"jobId" text,"mediaId" text,"sortingStatus" text,
      "mediaType" text,"durationSec" integer,"thumbUrl" text,"previewUrl" text,"fullUrl" text,
      "folderIds" jsonb,"seenAt" timestamp,"presentFields" jsonb)`;
    if (!full) params.push(JSON.stringify(page));
    // A second incremental page can fill a gap left by this traversal.
    // A new value is never allowed to replace a property changed since admission.
    const repeat = `($7::text IS NULL AND a."lastSeenAt" >= $5::timestamp AND a."updatedAt"=a."lastSeenAt")`;
    const observe = `(s."presentFields" ? 'folderIds' AND (a."updatedAt" < $5::timestamp OR
      (${repeat} AND a."folderMembershipKnown"=false)))`;
    const statements = fields.filter(k => k !== "folderIds").map(key => {
      const col = column(key);
      const missing = key === "mediaType" ? "= 'unknown'" : key === "duration" ? "= 0" : "IS NULL";
      return `"${col}"=CASE WHEN s."presentFields" ? '${key}' AND (a."updatedAt" < $5::timestamp
        OR (${repeat} AND a."${col}" ${missing})) THEN s."${col}" ELSE a."${col}" END`;
    });
    const sql = `WITH writer AS (${require("./vault-deletion-authority").writerSQL} RETURNING revision),
      src AS MATERIALIZED (
        SELECT s.* FROM ${source} CROSS JOIN writer
        WHERE s."agencyId"=$1::text AND s."creatorId"=$2::text AND s."jobId"=$3::text
          AND jsonb_typeof(s."presentFields")='array'
          AND NOT EXISTS (SELECT 1 FROM "VaultAssetDeletion" d
            WHERE d."agencyId"=$1::text AND d."creatorId"=$2::text AND d."mediaId"=s."mediaId" AND d.revision>$4::bigint)
      ), changed AS (
        UPDATE "CreatorMediaAsset" a SET
          "catalogActive"=true, "catalogGeneration"=COALESCE($7::text,a."catalogGeneration"),
          ${statements.join(",\n          ")},
          "folderIds"=CASE WHEN ${observe} THEN s."folderIds" ELSE a."folderIds" END,
          "sortingStatus"=CASE WHEN ${observe} THEN s."sortingStatus"
            WHEN NOT a."catalogActive" AND a."folderIds"='[]'::jsonb THEN 'UNKNOWN' ELSE a."sortingStatus" END,
          "folderMembershipKnown"=CASE WHEN ${observe} THEN true
            WHEN NOT a."catalogActive" AND a."folderIds"='[]'::jsonb THEN false ELSE a."folderMembershipKnown" END,
          "lastSeenAt"=GREATEST(a."lastSeenAt",s."seenAt"), "updatedAt"=GREATEST(a."updatedAt",$6::timestamp),
          "lastSeenJobId"=CASE WHEN ${observe} THEN s."jobId" ELSE a."lastSeenJobId" END
        FROM src s WHERE a."agencyId"=s."agencyId" AND a."creatorId"=s."creatorId" AND a."mediaId"=s."mediaId"
        RETURNING a."mediaId"
      ), added AS (
        INSERT INTO "CreatorMediaAsset" (
          id,"agencyId","creatorId","mediaId","catalogActive","catalogGeneration","sortingStatus","mediaType",
          "durationSec","thumbUrl","previewUrl","fullUrl","folderIds","folderMembershipKnown",
          "firstSeenAt","lastSeenAt","lastSeenJobId","createdAt","updatedAt"
        )
        SELECT s.id,s."agencyId",s."creatorId",s."mediaId",true,$7::text,s."sortingStatus",s."mediaType",
          s."durationSec",s."thumbUrl",s."previewUrl",s."fullUrl",s."folderIds",s."presentFields" ? 'folderIds',
          s."seenAt",s."seenAt",CASE WHEN s."presentFields" ? 'folderIds' THEN s."jobId" END,$6::timestamp,$6::timestamp
        FROM src s LEFT JOIN changed c ON c."mediaId"=s."mediaId" WHERE c."mediaId" IS NULL
        ON CONFLICT ("creatorId","mediaId") DO NOTHING RETURNING "mediaId"
      )
      SELECT count(*)::integer AS count ${full ? "" : ',array_agg("mediaId") AS ids'} FROM
        (SELECT * FROM changed UNION ALL SELECT * FROM added) applied`;
    if (db.$queryRawUnsafe) [outcome] = await db.$queryRawUnsafe(sql,...params);
    else {
      await db.$executeRawUnsafe(sql,...params);
      outcome = { count: page?.length ?? 0, ids: page?.map(r=>r.mediaId) };
    }
  } else {
    const rows = full ? await db.mediaLibraryScanItem.findMany({ where }) : page;
    outcome = await portable(db, job, rows, full, startedAt);
  }
  if (full) await db.mediaLibraryScanItem.deleteMany({ where });
  return outcome;
}

module.exports = { normalize, prepare, stage, publish };
