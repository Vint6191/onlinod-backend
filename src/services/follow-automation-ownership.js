"use strict";

// A receipt belongs to its delivery. Projection authority is narrower: both the
// current generation and its exact episode owner must still match.
function followCandidateScope(delivery) {
  return { agencyId: delivery.agencyId, creatorId: delivery.creatorId, fanId: delivery.targetId || delivery.fanId };
}
function followCandidateOwnerWhere(delivery) {
  const generation = Number(delivery.generation);
  return { ...followCandidateScope(delivery), generation: Number.isSafeInteger(generation) && generation >= 0 ? generation : -1, latestDeliveryId: delivery.id };
}
function followCandidateOwnerSql(candidate = "c", delivery = "d", deliveryId = "id") {
  return `${candidate}."generation"=${delivery}."generation" AND ${candidate}."latestDeliveryId"=${delivery}."${deliveryId}"`;
}
function ownsFollowCandidate(candidate, delivery) {
  return Boolean(candidate && delivery && candidate.agencyId === delivery.agencyId
    && candidate.creatorId === delivery.creatorId && candidate.fanId === (delivery.targetId || delivery.fanId)
    && Number.isSafeInteger(Number(delivery.generation)) && Number(candidate.generation) === Number(delivery.generation)
    && candidate.latestDeliveryId === delivery.id);
}
async function lockFollowCandidate(db, scope) {
  // Must run within the caller's transaction. This also serializes creation of
  // the recovery delivery with planning and concurrent snapshot publication.
  await db.$executeRawUnsafe('SELECT "id" FROM "FollowAutomationCandidate" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "fanId"=$3 FOR UPDATE', scope.agencyId, scope.creatorId, scope.fanId);
  return db.followAutomationCandidate.findFirst({ where: scope });
}
function maxFollowDeadline(existing, proposed) {
  const old = existing ? new Date(existing).getTime() : 0;
  return new Date(Math.max(Number.isFinite(old) ? old : 0, proposed.getTime()));
}
function followEpisodeBlockReason(delivery) {
  return delivery?.status === "COMMITTING" ? "follow_commit_pending"
    : delivery?.status === "RECONCILE_REQUIRED" ? "follow_reconcile_pending" : null;
}
module.exports = { followCandidateOwnerSql, followCandidateScope, followCandidateOwnerWhere, ownsFollowCandidate, lockFollowCandidate, maxFollowDeadline, followEpisodeBlockReason };
