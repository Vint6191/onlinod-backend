"use strict";

const LEGACY_DISCOVERY_STATES = ["ELIGIBLE", "DISCOVERED", "SKIPPED", "STALE", "ALREADY_LIKED"];

// State also represents automation facts. Only manual choices survive later
// discovery. Old installations stored the operator's verb as skipReason,
// whereas the hidden-audience rule used "blocked" (not "block").
function manualLikeDecision(row) {
  if (!row) return null;
  if (row.manualDecision) return row.manualDecision;
  // Older discovery used to reset state and skipReason, but retained the
  // explicit verb in latestError. A legacy restore cleared that marker.
  if (!row.decisionRevision && LEGACY_DISCOVERY_STATES.includes(row.state)) {
    if (row.latestError === "ignore") return "IGNORED";
    if (row.latestError === "block") return "BLOCKED";
    if (row.latestError === "canceled") return "CANCELED";
  }
  if (row.state === "IGNORED") return "IGNORED";
  if (row.state === "BLOCKED" && row.skipReason !== "blocked") return "BLOCKED";
  if (row.state === "CANCELED" && row.skipReason === "canceled") return "CANCELED";
  return null;
}

function likeSnapshotWhere(row) {
  return {
    id: row.id, agencyId: row.agencyId, creatorId: row.creatorId,
    contentType: "post", contentId: row.contentId, generation: row.generation,
    decisionRevision: row.decisionRevision ?? 0, manualDecision: row.manualDecision ?? null,
    state: row.state, latestStatus: row.latestStatus ?? null, latestDeliveryId: row.latestDeliveryId ?? null,
  };
}

// Only an explicit retry may resume a manually canceled delivery. A manual
// block or ignore requires restore even if a retry came from queue history.
function likeProjectionWhere(delivery, { manualRetry = false, claimOwnerId } = {}) {
  const candidateId = delivery.payload?.candidateId;
  return {
    agencyId: delivery.agencyId, creatorId: delivery.creatorId,
    contentType: "post", contentId: String(delivery.targetId || delivery.payload?.postId || ""),
    ...(candidateId ? { id: String(candidateId) } : {}),
    generation: delivery.generation ?? 1,
    AND: [
      claimOwnerId === undefined
        ? { OR: [{ latestDeliveryId: null }, { latestDeliveryId: delivery.id }] }
        : { latestDeliveryId: claimOwnerId },
      manualRetry ? { OR: [{ manualDecision: null }, { manualDecision: "CANCELED" }] } : { manualDecision: null },
      { state: { notIn: manualRetry ? ["BLOCKED", "IGNORED"] : ["BLOCKED", "IGNORED", "CANCELED"] } },
      { OR: [
        { decisionRevision: { gt: 0 } }, { state: { notIn: LEGACY_DISCOVERY_STATES } }, { latestError: null },
        { latestError: { notIn: manualRetry ? ["block", "ignore"] : ["block", "ignore", "canceled"] } },
      ] },
    ],
  };
}

module.exports = { manualLikeDecision, likeProjectionWhere, likeSnapshotWhere };
