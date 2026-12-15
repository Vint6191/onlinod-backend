"use strict";

const { demandsFor, disposition } = require("./fan-point-coverage");
const { deriveJobPhase } = require("./job-phase");
const { TOTAL } = require("./fan-value-field-authority");
const { trustedCollectionTimestamp } = require("./analytics-freshness-policy");

// The plain Fan Value request has no consumer override, campaign revision,
// action or relationship generation. Use its actual coordinates. Limit before
// the job lookup, so a single old fan cannot make a page scan all jobs.
const LOOKUP_VALUE_SQL = `
  SELECT w."fanId", p.*, j.id, j.status, j."leaseUntil", j."nextRunAt",
         j."completedAt", j."updatedAt",
         CASE WHEN p.outcome='PENDING' AND j.status='CLAIMED' THEN j.continuation END AS continuation
    FROM jsonb_to_recordset($3::jsonb) AS w("fanId" text, "demandKey" text)
    CROSS JOIN LATERAL (
      SELECT r."jobId",r."confirmedAt",r.outcome,r."freshUntil",r."retryAt",r.code
        FROM "FanPointReceipt" r
       WHERE r."agencyId"=$1 AND r."creatorId"=$2 AND r."demandKey"=w."demandKey" AND r."fanId"=w."fanId"
       ORDER BY r."confirmedAt" DESC,r."jobId" DESC LIMIT 1
    ) p
    CROSS JOIN LATERAL (
      SELECT id,status,"leaseUntil","nextRunAt","completedAt","updatedAt",continuation
        FROM "JobInstance" WHERE id=p."jobId" AND "agencyId"=$1 AND "creatorId"=$2
         AND "jobKey"='fan_data_point_refresh' LIMIT 1
    ) j`;

function receiptView(row, now) {
  const phase = deriveJobPhase(row, now);
  const pending = row.outcome === "PENDING";
  const common = { fanId: row.fanId, jobId: row.id, refreshScheduled: false,
    confirmedAt: row.confirmedAt.toISOString(), retryAt: null, leaseUntil: null, phaseReason: null };
  if (pending) {
    // A job with a terminal phase and no receipt for this item is not evidence
    // of a successful read. Never import the result of another fan.
    if (["FAILED", "PARTIAL", "DONE"].includes(row.status)) {
      // A terminated job may still hold its original per-fan reservation.
      // Without a per-fan result even DONE cannot certify this item.
      const settled = row.completedAt || row.updatedAt;
      const delayed = disposition(row.fanId, { ...row, params: { fanIds: [row.fanId] } }, row, now);
      return { ...common, confirmedAt: settled.toISOString(), phase: "FAILED", coverage: "FAILED",
        reason: delayed?.reason || "same_bucket_failed", retryAt: delayed?.retryAt || null,
        code: "FAN_REFRESH_EVIDENCE_MISSING" };
    }
    if (!["CLAIMED", "PUBLISHING", "SCHEDULED", "PAUSED"].includes(row.status)) return null;
    return { ...common, reason: "already_in_flight", refreshScheduled: true, phase: phase.status,
      phaseReason: phase.reason, leaseUntil: phase.leaseUntil, retryAt: phase.retryAt };
  }
  const prior = disposition(row.fanId, row, row, now);
  if (row.outcome === "FAILED") {
    const code = typeof row.code === "string" && /^[A-Z][A-Z_0-9]{0,79}$/.test(row.code) ? row.code : "FAN_PROFILE_FAILED";
    return { ...common, reason: prior?.reason || "same_bucket_failed", retryAt: prior?.retryAt || null,
      coverage: "FAILED", phase: "FAILED", code };
  }
  if (!prior || !["CONFIRMED", "UNAVAILABLE", "REUSED", "REUSED_UNAVAILABLE"].includes(row.outcome)) return null;
  return { ...common, ...prior, phase: prior.coverage === "UNAVAILABLE" ? "UNAVAILABLE" : "DONE" };
}

async function readFanValueReceipts(db, { agencyId, creatorId, ids, now }) {
  const result = new Map();
  if (!ids.length) return result;
  const key = demandsFor({});
  const rows = await db.$queryRawUnsafe(LOOKUP_VALUE_SQL, agencyId, creatorId,
    JSON.stringify(ids.map(fanId => ({ fanId, demandKey: key(fanId) }))));
  for (const row of rows) {
    const view = receiptView(row, now);
    if (view) result.set(row.fanId, view);
  }
  return result;
}

// The original failure is part of history. Stop advertising it once the
// requested field itself has a newer proof, even from another covered source.
function currentOutcomes(receipts, items, now) {
  const byId = new Map(items.map(item => [item.onlyFansUserId, item]));
  return [...receipts.values()].filter(row => {
    if (!row.coverage) return true;
    const item = byId.get(row.fanId);
    const value = item?.value;
    if (!value || item.fieldIssues?.some(issue => issue.field === TOTAL && issue.code === "CONFLICT")) return true;
    const field = value.availability === "UNAVAILABLE" ? "availability"
      : value.availability === "AVAILABLE" && value[TOTAL] != null ? TOTAL : null;
    if (row.coverage === "CONFIRMED" && field === TOTAL ||
        row.coverage === "UNAVAILABLE" && field === "availability") return true;
    const at = field && trustedCollectionTimestamp(value.fieldAuthority?.[field]?.observedAt, now);
    return !at || +at <= Date.parse(row.confirmedAt);
  });
}

module.exports = { LOOKUP_VALUE_SQL, readFanValueReceipts, currentOutcomes };
