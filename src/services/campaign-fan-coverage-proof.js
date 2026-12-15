"use strict";

const { confirmedValueTimeSql } = require("./fan-value-field-authority");
const { COLLECTION_FUTURE_SKEW_TOLERANCE_MS } = require("./analytics-freshness-policy");

// Current coverage can supersede an unavailable outcome. The original Work
// receipt still describes the read which returned 404. A component, estimate,
// unversioned amount or active conflict has no confirmed total timestamp.
const newerDemandProof = (at) => `(d."satisfiedRevision" = d."requestedRevision"
  AND ${at} >= d."requestedFreshnessCutoffAt" AND ${at} > d."lastObservedAt")`;
const newerWorkProof = (at, demand) => `(w."status" = 'UNAVAILABLE'
  AND ${at} > w."observedAt" AND ${at} >= w."freshnessCutoffAt"
  AND ((w."demandId" IS NULL AND w."requestedRevision" = 0)
    OR (w."demandId" = ${demand}."id" AND w."requestedRevision" = ${demand}."requestedRevision")))`;

// Compatibility for records written by older releases. Use only the indexed
// unavailable subset, within this creator and the current coverage generation.
// No writes on read, no historical Work scan, no provider requests.
const proof = `JOIN "CreatorFanValueCurrent" v ON v."creatorId"=f."creatorId" AND v."fanId"=f."id"
  CROSS JOIN LATERAL (SELECT ${confirmedValueTimeSql()} AS at OFFSET 0) p`;
const validTotal = `v."availability"='AVAILABLE'
  AND p.at <= (statement_timestamp() AT TIME ZONE 'UTC') + interval '${COLLECTION_FUTURE_SKEW_TOLERANCE_MS} milliseconds'`;
const unavailableDebtSql = `EXISTS (
  SELECT 1 FROM "CreatorFanRefreshDemand" d
  WHERE d."creatorId"=$1 AND d.status='UNAVAILABLE' AND NOT EXISTS (
    SELECT 1 FROM "CreatorFan" f ${proof}
    WHERE f."creatorId"=d."creatorId" AND f."onlyFansUserId"=d."onlyFansUserId"
      AND ${validTotal} AND ${newerDemandProof("p.at")}
    LIMIT 1 OFFSET 0
  )
)`;
const coveredWorkSql = `CASE WHEN c."fanValueUnavailable">0 AND c."fanValueCoverageScanRunId"=c."activeGeneration" THEN (
  SELECT jsonb_build_object('reused',count(*) FILTER (WHERE w."requestedRevision"=0),
    'updated',count(*) FILTER (WHERE w."requestedRevision">0))
  FROM "CreatorCampaignFanRefreshWork" w
  JOIN "CreatorFan" f ON f."creatorId"=w."creatorId" AND f."onlyFansUserId"=w."onlyFansUserId"
  ${proof}
  LEFT JOIN LATERAL (
    SELECT d."id", d."requestedRevision" FROM "CreatorFanRefreshDemand" d
    WHERE d."id"=w."demandId" AND d."creatorId"=w."creatorId" AND d."onlyFansUserId"=w."onlyFansUserId"
      AND d."satisfiedRevision"=d."requestedRevision" AND p.at>=d."requestedFreshnessCutoffAt"
      AND (d.status='COMPLETE' OR (d.status='UNAVAILABLE' AND ${newerDemandProof("p.at")}))
    LIMIT 1
  ) d ON true
  WHERE w."creatorId"=c."creatorId" AND w."scanRunId"=c."fanValueCoverageScanRunId"
    AND ${newerWorkProof("p.at", "d")} AND ${validTotal}
) END`;

function effectiveCoverage(state, recovered) {
  if (!state || !recovered) return state;
  const { reused, updated } = recovered;
  const n = reused + updated;
  if (!n || n > state.fanValueUnavailable) return state;
  const remaining = state.fanValueUnavailable - n;
  const complete = !remaining && !state.fanValueOutstanding && !state.fanValueFailed;
  const fanOnly = state.status === "PARTIAL" && !state.retryAfterAt
    && state.membershipCoverageStatus === "COMPLETE" && state.campaignFrontierFreshnessStatus === "COMPLETE"
    && (!state.lastErrorCode || state.lastErrorCode.startsWith("CAMPAIGN_FAN_VALUE_REFRESH_"));
  return { ...state, fanValueAlreadyFresh: state.fanValueAlreadyFresh + reused,
    fanValueSucceeded: state.fanValueSucceeded + updated, fanValueUnavailable: remaining,
    ...(complete ? { fanValueFreshnessStatus: "COMPLETE" } : {}),
    ...(complete && fanOnly ? { status: "COMPLETE", lastErrorCode: null, lastErrorMessage: null } : {}),
    ...(!complete && fanOnly && state.lastErrorCode === "CAMPAIGN_FAN_VALUE_REFRESH_PARTIAL" ? {
      lastErrorMessage: `Campaign membership is complete; ${state.fanValueFailed} FanData refreshes failed; ${remaining} unavailable`,
    } : {}) };
}

async function readEffectiveCoverage(db, creatorId) {
  if (typeof db.$queryRawUnsafe !== "function") {
    return await db.creatorCampaignCollectionState?.findUnique?.({ where: { creatorId } }) || null;
  }
  // Substitute the existing state lookup so old counters and current evidence
  // come from a single statement, including under READ COMMITTED.
  const [row] = await db.$queryRawUnsafe(`SELECT c.*, ${coveredWorkSql} AS recovered
    FROM "CreatorCampaignCollectionState" c WHERE c."creatorId"=$1`, creatorId);
  if (!row) return null;
  const { recovered, ...state } = row;
  return effectiveCoverage(state, recovered);
}

module.exports = { newerDemandProof, newerWorkProof, unavailableDebtSql, coveredWorkSql, effectiveCoverage, readEffectiveCoverage };
