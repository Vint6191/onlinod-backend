"use strict";

const { deriveJobPhase } = require("./job-phase");
const { requestsValue } = require("./fan-data-batch-authority");
const { readFanValueReceipts } = require("./fan-value-receipt-read");
const { confirmedValueAt, hasConflict, TOTAL } = require("./fan-value-field-authority");
const { trustedCollectionTimestamp, CAMPAIGN_FAN_VALUE_FRESHNESS_MS } = require("./analytics-freshness-policy");

// The page supplies external fan IDs, never CreatorFan primary keys. Each
// lookup stops at a unique row. A normal join against even a small page can
// otherwise become a hash join over every demand/job in the creator's history.
// Keep the job's parameters and the other fans' results out of the response.
const PAGE_DEMAND_SQL = `
 SELECT f.id AS "fanId", d.status, d."lastError", d."retryAttempts", d."nextRetryAt", d."activeRefreshJobId",
        j.id AS "jobId", j.status AS "jobStatus", j."leaseUntil", j."nextRunAt", j.continuation,
        j.fields, p.outcome
 FROM unnest($3::text[]) f(id)
 CROSS JOIN LATERAL (
   SELECT id,status,"lastError","retryAttempts","nextRetryAt","activeRefreshJobId","activeRefreshRevision","requestedRevision"
   FROM "CreatorFanRefreshDemand"
   WHERE "agencyId"=$1 AND "creatorId"=$2 AND "onlyFansUserId"=f.id AND status IN ('QUEUED','FAILED')
     AND "requestedRevision">"satisfiedRevision"
   LIMIT 1
 ) d
 LEFT JOIN LATERAL (
   SELECT id,status,"leaseUntil","nextRunAt",continuation,
          CASE WHEN params ? 'refreshTargets' THEN
            (SELECT target->'refreshFields' FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(params->'refreshTargets')='array' THEN params->'refreshTargets' ELSE '[]'::jsonb END
            ) target WHERE target->>'fanId'=f.id LIMIT 1)
          ELSE COALESCE(params->'refreshFields','[]'::jsonb) END AS fields
   FROM "JobInstance"
   WHERE id=d."activeRefreshJobId" AND "agencyId"=$1 AND "creatorId"=$2
     AND d.status='QUEUED' AND d."activeRefreshRevision"=d."requestedRevision"
     AND "jobKey"='fan_data_point_refresh' AND (params->'fanIds') @> jsonb_build_array(f.id)
     AND (NOT params ? 'campaignRefreshDemandFanIds' OR
          (params->'campaignRefreshDemandFanIds') @> jsonb_build_array(f.id))
     AND (NOT params ? 'campaignRefreshAttempts' OR (params->'campaignRefreshAttempts') @>
          jsonb_build_array(jsonb_build_object('fanId',f.id,'requirementId',d.id,'revision',d."requestedRevision")))
   LIMIT 1
 ) j ON true
 LEFT JOIN LATERAL (
   SELECT outcome FROM "FanPointReceipt" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "jobId"=j.id AND "fanId"=f.id LIMIT 1
 ) p ON true`;

function campaignPhase(row, now) {
  if (!row) return null;
  const retryAt = row.nextRetryAt > now ? row.nextRetryAt.toISOString() : null;
  if (row.status === "FAILED") return { status: "FAILED", reason: "refresh_failed", retryAt };
  if (!row.activeRefreshJobId) return retryAt
    ? { status: "WAITING", reason: "retry_delay", retryAt }
    : { status: "QUEUED", reason: "awaiting_assignment" };
  if (!row.jobId || !Array.isArray(row.fields) || !requestsValue(row.fields))
    return { status: "WAITING", reason: "awaiting_assignment" };
  if (row.outcome && row.outcome !== "PENDING") {
    // This fan's receipt outranks the ongoing tail of the same job.
    return row.outcome === "FAILED"
      ? { status: "FAILED", reason: "refresh_failed", jobId: row.jobId, retryAt }
      : { status: "WAITING", reason: "awaiting_reconciliation", jobId: row.jobId };
  }
  const phase = deriveJobPhase({ ...row, status: row.jobStatus }, now);
  if (["DONE", "PARTIAL", "CANCELLED", "UNKNOWN"].includes(phase.status))
    return { status: "WAITING", reason: "awaiting_reconciliation", jobId: row.jobId };
  return { ...phase, jobId: row.jobId, retryAt: phase.retryAt || retryAt };
}

function valueReason(value, issues, at, now, freshnessMs, laterRevenue) {
  if (value?.availability === "UNAVAILABLE")
    return at && +at + freshnessMs > +now ? "unavailable" : "unavailable_stale";
  if (hasConflict(issues, TOTAL)) return "conflict";
  if (value?.availability === "MALFORMED") return "invalid";
  if (value?.[TOTAL] == null || value.availability !== "AVAILABLE") return "missing";
  if (!at) return "unverified";
  if (laterRevenue) return "later_revenue";
  return +at + freshnessMs <= +now ? "expired" : null;
}

async function readFanRefreshPhases(db, { agencyId, creatorId, ids, now }) {
  const rows = ids.length ? await db.$queryRawUnsafe(PAGE_DEMAND_SQL, agencyId, creatorId, ids) : [];
  const byId = new Map(rows.map(row => [row.fanId, row]));
  const receipts = await readFanValueReceipts(db, { agencyId, creatorId, ids, now });
  return (id, value, issues, laterRevenue = false, freshnessMs = CAMPAIGN_FAN_VALUE_FRESHNESS_MS) => {
    const at = trustedCollectionTimestamp(confirmedValueAt(value, issues), now);
    const demand = byId.get(id), point = receipts.get(id);
    let phase = campaignPhase(demand, now);
    if (point?.refreshScheduled && phase?.status !== "RUNNING"
        && (!phase || point.phase === "RUNNING" || phase.status === "FAILED")) {
      phase = { status: point.phase, reason: point.phaseReason, jobId: point.jobId, leaseUntil: point.leaseUntil, retryAt: point.retryAt };
    } else if (!phase && point?.phase === "FAILED" && (!at || +at <= Date.parse(point.confirmedAt))) {
      phase = { status: "FAILED", reason: "refresh_failed", jobId: point.jobId, retryAt: point.retryAt };
    }
    return {
      valueReason: valueReason(value, issues, at, now, freshnessMs, laterRevenue),
      fanRefresh: { status: phase?.status || "IDLE", reason: phase?.reason || null, jobId: phase?.jobId || null,
        leaseUntil: phase?.leaseUntil || null, retryAt: phase?.retryAt || null, serverNow: now.toISOString() },
      fanDataRetryAttempts: demand?.retryAttempts || 0,
      fanDataError: phase?.status === "FAILED" ? demand?.lastError || point?.code || null : null,
    };
  };
}
module.exports = { readFanRefreshPhases };
