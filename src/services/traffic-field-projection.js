"use strict";
const { TOTAL, valueFieldState } = require("./fan-value-field-authority");

// Read the same six independent field clocks as /current, with bigint money
// outside JSON. The canonical revenue maximum can decrease or become null.
async function readTrafficEvidence(tx, { id, agencyId, creatorId, fanId }) {
  const [row] = await tx.$queryRawUnsafe(`
    WITH observation AS MATERIALIZED (
      SELECT clock_timestamp() AS "authorityNow", onlinod_traffic_revenue_at_v4($1,$2,$3) AS "revenueAt"
    ), signal AS (
      UPDATE "TrafficFanSignal" s SET "lastRevenueAt"=o."revenueAt" FROM observation o
      WHERE s.id=$4 AND s."creatorId"=$2 AND s."agencyId"=$1 AND s."fanId"=$3
        AND s."lastRevenueAt" IS DISTINCT FROM o."revenueAt"
    ), projection AS (
      UPDATE "TrafficFanProjection" p SET "lastRevenueAt"=o."revenueAt" FROM observation o
      WHERE p.id=$4 AND p."creatorId"=$2 AND p."agencyId"=$1 AND p."fanId"=$3
        AND p."lastRevenueAt" IS DISTINCT FROM o."revenueAt"
    )
    SELECT o.*,d.state AS "issues",v.availability,v."totalNetCents" AS "platformReportedTotalSpendCents",
      v."messagesNetCents" AS "messagesSpentCents",v."tipsNetCents" AS "tipsSpentCents",
      v."subscriptionsNetCents" AS "subscriptionsSpentCents",v."postsNetCents" AS "postsSpentCents",
      v."streamsNetCents" AS "streamsSpentCents",v."platformReportedTotalSpendCentsAuthorityVersion",
      v."messagesSpentCentsAuthorityVersion",v."tipsSpentCentsAuthorityVersion",v."subscriptionsSpentCentsAuthorityVersion",
      v."postsSpentCentsAuthorityVersion",v."streamsSpentCentsAuthorityVersion"
    FROM observation o LEFT JOIN "CreatorFan" f ON f."agencyId"=$1 AND f."creatorId"=$2 AND f."onlyFansUserId"=$3
      LEFT JOIN "CreatorFanValueCurrent" v ON v."creatorId"=$2 AND v."agencyId"=$1 AND v."fanId"=f.id
      LEFT JOIN "FanFieldDiagnostics" d ON d."fanId"=f.id`, agencyId, creatorId, fanId, id);
  const { fields } = valueFieldState(row, row.authorityNow, undefined, row.issues);
  const money = field => fields[field].confirmed ? String(row[field]) : null;
  const verified = JSON.stringify({ agencyId, creatorId, fanId, Total: money(TOTAL),
    Messages: money("messagesSpentCents"), Tips: money("tipsSpentCents"), Subscribes: money("subscriptionsSpentCents"),
    Posts: money("postsSpentCents"), Streams: money("streamsSpentCents") });
  return { verified, observedAt: fields[TOTAL].confirmed ? new Date(fields[TOTAL].observedAt) : null,
    revenueAt: row.revenueAt };
}

module.exports = { readTrafficEvidence };
