"use strict";

const { scopeSql, scopeParams } = require("./home-scope-repository");
const { runDbTransaction } = require("./db-transaction-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { authorityTimeSql } = require("./fan-subscription-decision");

// A published scan fixes membership, not visibility. For all SQL readers
// r is the current relationship and i is a member of that same cohort.
function relationshipJoinSql() {
  return `JOIN "CreatorFanRelationshipCurrent" r
    ON r."agencyId"=i."agencyId" AND r."creatorId"=i."creatorId" AND r."onlyFansUserId"=i."fanId"`;
}
function hiddenOnlineSql() {
  return `(r."lastSeenAt" IS NULL AND ${authorityTimeSql("r", "lastSeenAt")} IS NOT NULL)`;
}

// Count metadata is committed with the published head. Do not COUNT subscriber
// rows or expose the partially built next generation while it is scanning.
function subscriberHeadJoins() {
  return `LEFT JOIN "SubscriberDirectoryState" sd ON sd."creatorId"=c.id AND sd."agencyId"=c."agencyId"
    LEFT JOIN "SubscriberScanRun" sr ON sr.id=sd."currentRunId" AND sr."creatorId"=c.id AND sr."agencyId"=c."agencyId"
      AND sr."publicationGeneration"=sd."publishedGeneration" AND sd."publishedGeneration">0
      AND sr.status='PUBLISHED' AND sr."publicationStatus"='COMPLETE' AND sr."sourceType"='all'
      AND sr."hasMore"=false AND sr."fanProjectionStatus"='COMPLETE'
      AND sr."fanProjectionCursorOffset">=sr."nextOffset" AND sr."fanProjectionCount">=sr."scannedCount"
      AND sd."totalCount"=sr."scannedCount" AND sd."totalCount">=0
      AND sd."publishedAt"=sr."publishedAt" AND sd."publishedAt" IS NOT NULL`;
}
function subscriberStaleSql(now) {
  return `(sd.status<>'READY' OR sd."publicationGeneration">sd."publishedGeneration"
    OR sd."publishedAt">(${now}::timestamptz AT TIME ZONE 'UTC')+interval '5 minutes'
    OR COALESCE(sd."nextScanAt",sd."publishedAt"+sd."scanEveryDays"*interval '1 day')<=(${now}::timestamptz AT TIME ZONE 'UTC'))`;
}
function subscriberHeadColumns(now = "$11") {
  return `CASE WHEN sr.id IS NOT NULL THEN sd."totalCount" ELSE NULL END AS subscriber_count,
    CASE WHEN sr.id IS NOT NULL THEN sd."publishedAt" ELSE NULL END AS subscribers_updated_at,
    CASE WHEN sr.id IS NOT NULL THEN ${subscriberStaleSql(now)} ELSE true END AS subscribers_stale`;
}
function count(value) {
  if (value == null) return null;
  const n=Number(value);if(!Number.isSafeInteger(n)||n<0)throw Error("SUBSCRIBER_SUMMARY_COUNT_INVALID");return n;
}
function iso(value) { return value ? new Date(value).toISOString() : null; }
function audienceFromRow(row) {
  return {subscriberCount:count(row?.subscriber_count),publishedAt:iso(row?.subscribers_updated_at),stale:row?.subscribers_stale!==false};
}
async function readCreatorAudience({ db, creatorId, now }) {
  const [row]=await db.$queryRawUnsafe(`SELECT ${subscriberHeadColumns("$2")} FROM "CreatorAccount" c
    ${subscriberHeadJoins()} WHERE c.id=$1 AND c."deletedAt" IS NULL`,creatorId,now);
  return audienceFromRow(row);
}
// All audience surfaces use the same publication barrier. A state row exists
// before the first source pass, so its default zero counts are not evidence of
// an empty audience. Keep its control metadata and the head proof in one MVCC
// snapshot; callers can join this read with rows/status in that same snapshot.
async function readPublishedSubscriberDirectory({ db, agencyId, creatorId, countOnPage = false }) {
  return runDbTransaction(db, async tx => {
    const now = await dbAuthorityNow({ db: tx });
    // Only the Automation screens need live visibility. The list gets both
    // counters in its own filtered aggregate; Home stays head-only.
    const hidden = countOnPage ? "" : `, CASE WHEN sr.id IS NOT NULL THEN (
      SELECT COUNT(*) FROM "SubscriberScanItem" i ${relationshipJoinSql()}
       WHERE i."runId"=sr.id AND i."creatorId"=c.id AND i."agencyId"=c."agencyId" AND ${hiddenOnlineSql()}
    ) END AS current_hidden_count`;
    const [state, rows] = await Promise.all([
      tx.subscriberDirectoryState.findFirst({ where: { agencyId, creatorId } }),
      tx.$queryRawUnsafe(`SELECT sr.id AS published_run_id, ${subscriberHeadColumns("$3")}${hidden}
        FROM "CreatorAccount" c ${subscriberHeadJoins()}
        WHERE c.id=$1 AND c."agencyId"=$2 AND c."deletedAt" IS NULL`, creatorId, agencyId, now),
    ]);
    const published = Boolean(rows[0]?.published_run_id);
    const projected = published && state && !countOnPage
      ? { ...state, currentHiddenCount: count(rows[0].current_hidden_count) } : state;
    return { state: projected || null, published, fresh: published && rows[0].subscribers_stale === false, serverNow: now };
  }, { isolationLevel: "RepeatableRead" });
}
async function readHomeAudience(input) {
  if (!input.money) return {available:false,totalSubscribers:null,coverage:{totalCreators:0,reportingCreators:0,staleCreators:0},oldestPublishedAt:null};
  const [row]=await input.db.$queryRawUnsafe(`${scopeSql()} SELECT COUNT(*) AS total,
    COUNT(sr.id) AS reporting,COUNT(*) FILTER(WHERE sr.id IS NOT NULL AND ${subscriberStaleSql("$6")}) AS stale,
    SUM(sd."totalCount") FILTER(WHERE sr.id IS NOT NULL) AS subscribers,
    MIN(sd."publishedAt") FILTER(WHERE sr.id IS NOT NULL) AS oldest FROM visible c ${subscriberHeadJoins()}`,...scopeParams(input),input.now);
  const total=count(row?.total)||0,reporting=count(row?.reporting)||0,complete=total===reporting;
  return {available:true,totalSubscribers:complete?count(row?.subscribers)||0:null,
    coverage:{totalCreators:total,reportingCreators:reporting,staleCreators:count(row?.stale)||0},
    oldestPublishedAt:complete?iso(row?.oldest):null};
}

module.exports={subscriberHeadJoins,subscriberHeadColumns,readCreatorAudience,readHomeAudience,audienceFromRow,readPublishedSubscriberDirectory,
  relationshipJoinSql, hiddenOnlineSql};
