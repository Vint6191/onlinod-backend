"use strict";

const { ACTIVE_WRITE_WORKFLOW_STATUSES } = require("./automation-delivery-statuses");
const { deliveryRequiresReconciliation, unresolvedDeliveryWhere } = require("./automation-outcome-contract");
const { SFS_MODULE_KEY, SFS_TARGET_SCAN_JOB_KEY, SFS_FOLLOW_TARGET_ACTION_TYPE, SFS_UNFOLLOW_TARGET_ACTION_TYPE } = require("./sfs-constants");

const ACTIVE_CANDIDATE_STATES = new Set([
  "QUEUED", "FOLLOWING", "SCANNING", "ACTING", "UNFOLLOW_DUE", "UNFOLLOWING",
  "RECOVERY_REQUIRED", "SCAN_RETRY", "RETRY_SCHEDULED",
]);
const ACTIVE_DELIVERIES = new Set(ACTIVE_WRITE_WORKFLOW_STATUSES);
const ACTIVE_SCAN_STATUSES = new Set(["SCHEDULED", "CLAIMED", "RUNNING", "RETRY_SCHEDULED", "PAUSED"]);
const TERMINAL_STATUSES = new Set(["COMPLETED", "FAILED", "CANCELED", "SKIPPED"]);
const unique = values => [...new Set(values.filter(value => typeof value === "string" && value))];

function belongsToCandidate(row, candidate) {
  return row && row.agencyId === candidate.agencyId && row.creatorId === candidate.creatorId
    && row.fanId === candidate.targetUserId && row.targetId === candidate.targetUserId
    && row.generation === candidate.generation && row.payload?.candidateId === candidate.id;
}
function terminalDelivery(row, candidate) {
  return belongsToCandidate(row, candidate) && TERMINAL_STATUSES.has(row.status)
    && !deliveryRequiresReconciliation(row);
}
function terminalEpisode(candidate, byId) {
  const cleanup = byId.get(candidate.safetyUnfollowDeliveryId);
  if (cleanup?.actionType === SFS_UNFOLLOW_TARGET_ACTION_TYPE && terminalDelivery(cleanup, candidate)) return true;
  const latest = byId.get(candidate.latestDeliveryId);
  if (!terminalDelivery(latest, candidate)) return false;
  if (latest.actionType === SFS_UNFOLLOW_TARGET_ACTION_TYPE) return true;
  // A completed owned FOLLOW or COMMENT is only a stage of its physical cycle:
  // it cannot discharge a missing scan/cleanup obligation by itself.
  return latest.actionType === SFS_FOLLOW_TARGET_ACTION_TYPE && candidate.phase === "FOLLOW"
    && latest.status !== "COMPLETED";
}

// Called under the existing SFS mutation fence by planner, and read-only by the
// card projection. Two batched reads avoid a query per candidate. The reason is
// never persisted: normal reconciliation/expiry can remove it immediately.
async function readSfsEpisodeBlocks(db, { agencyId, creatorId, candidates }) {
  const result = new Map();
  if (!candidates.length) return result;
  const fanIds = unique(candidates.map(row => row.targetUserId));
  const deliveryIds = unique(candidates.flatMap(row => [row.latestDeliveryId, row.safetyUnfollowDeliveryId]));
  const scanIds = unique(candidates.filter(row => row.phase === "SCAN").map(row => row.scanJobId));
  const [deliveries, scans] = await Promise.all([
    fanIds.length || deliveryIds.length ? db.automationDelivery.findMany({
      where: { agencyId, creatorId, moduleKey: SFS_MODULE_KEY, OR: [
        ...(fanIds.length ? [{ fanId: { in: fanIds }, OR: [
          { status: { in: ACTIVE_WRITE_WORKFLOW_STATUSES } }, unresolvedDeliveryWhere(),
        ] }] : []),
        ...(deliveryIds.length ? [{ id: { in: deliveryIds } }] : []),
      ] },
      select: { id: true, agencyId: true, creatorId: true, fanId: true, targetId: true, generation: true,
        actionType: true, payload: true, status: true, failureCategory: true, result: true },
    }) : [],
    scanIds.length ? db.jobInstance.findMany({
      where: { agencyId, creatorId, jobKey: SFS_TARGET_SCAN_JOB_KEY, id: { in: scanIds } },
      select: { id: true, status: true, params: true },
    }) : [],
  ]);
  const byId = new Map(deliveries.map(row => [row.id, row]));
  const byScanId = new Map(scans.map(row => [row.id, row]));
  const activeByFan = new Map();
  for (const row of deliveries) {
    if (!ACTIVE_DELIVERIES.has(row.status) && !deliveryRequiresReconciliation(row)) continue;
    const reason = deliveryRequiresReconciliation(row) ? "sfs_reconcile_pending"
      : row.status === "COMMITTING" ? "sfs_commit_pending" : "sfs_episode_active";
    const previous = activeByFan.get(row.fanId);
    if (!previous || previous === "sfs_episode_active" || reason === "sfs_reconcile_pending") activeByFan.set(row.fanId, reason);
  }
  for (const candidate of candidates) {
    // Any unresolved SFS effect on this target prevents a new physical cycle;
    // an older generation does not acquire ownership of the current projection.
    let reason = activeByFan.get(candidate.targetUserId) || null;
    const scan = byScanId.get(candidate.scanJobId);
    if (!reason && candidate.phase === "SCAN" && scan && ACTIVE_SCAN_STATUSES.has(scan.status)
      && scan.params?.candidateId === candidate.id && scan.params?.candidateGeneration === candidate.generation) {
      reason = "sfs_scan_pending";
    }
    const terminal = !reason && terminalEpisode(candidate, byId);
    if (!reason && !terminal && ACTIVE_CANDIDATE_STATES.has(candidate.state)) reason = "sfs_episode_active";
    result.set(candidate.id, { reason, terminal });
  }
  return result;
}

module.exports = { readSfsEpisodeBlocks };
