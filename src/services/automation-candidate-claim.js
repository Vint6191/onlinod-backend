"use strict";

const { deliveryRequiresReconciliation, deliveryOutcomeSnapshotWhere } = require("./automation-outcome-contract");
const { likeDeliveryIdempotencyKey } = require("./likes-rules");

class CandidateClaimConflict extends Error {}

function matchesTarget(delivery, candidate) {
  const { agencyId, creatorId, payload, targetId, fanId } = delivery;
  if (!candidate || agencyId !== candidate.agencyId || creatorId !== candidate.creatorId ||
      delivery.originKind !== "AUTOMATION") return false;
  if (payload?.candidateId && payload.candidateId !== candidate.id) return false;
  if (delivery.moduleKey === "follow_back") {
    return !!candidate.fanId && delivery.actionType === "FOLLOW_BACK" && (targetId || fanId) === candidate.fanId &&
      (!fanId || fanId === candidate.fanId) && (!payload?.fanId || payload.fanId === candidate.fanId);
  }
  return !!candidate.contentId && delivery.moduleKey === "likes" && delivery.actionType === "LIKE_POST" &&
    (targetId || payload?.postId) === candidate.contentId && (!payload?.postId || payload.postId === candidate.contentId) &&
    (!fanId || fanId === candidate.ownerFanId) && (!payload?.authorId || payload.authorId === candidate.ownerFanId);
}

// A mismatched pointer is not a license to steal. Only the planner's unique
// key and a strictly earlier, closed, no-effect predecessor permit a handoff.
// The active-target index covers a non-null target; never infer age from ids.
function canReplace(delivery, candidate, previous) {
  if (!previous || !delivery.targetId || previous.targetId !== delivery.targetId ||
      previous.moduleKey !== delivery.moduleKey || previous.generation > delivery.generation ||
      !matchesTarget(previous, candidate)) return false;
  const key = delivery.moduleKey === "likes"
    ? likeDeliveryIdempotencyKey({ creatorId: delivery.creatorId, contentId: delivery.targetId })
    : `follow_back:${delivery.creatorId}:${delivery.targetId}:${delivery.generation}`;
  return !!key && delivery.idempotencyKey === key &&
    ["FAILED", "SKIPPED"].includes(previous.status) && previous.claimUntil == null &&
    previous.result?.outcomeState === "PROVEN_NO_EFFECT" && previous.result?.writeReachedWire !== true &&
    previous.result?.provenNoEffect !== false &&
    !deliveryRequiresReconciliation(previous) && previous.createdAt < delivery.createdAt &&
    previous.finishedAt != null && previous.finishedAt < delivery.createdAt;
}

async function observeCandidateClaim(db, delivery, candidate) {
  const observation = { candidate, permitted: false, previous: null };
  if (!matchesTarget(delivery, candidate) || delivery.generation !== candidate.generation) return observation;
  if (candidate.latestDeliveryId == null || candidate.latestDeliveryId === delivery.id) {
    observation.permitted = true;
    return observation;
  }
  observation.previous = await db.automationDelivery.findFirst({
    where: { id: candidate.latestDeliveryId, agencyId: delivery.agencyId, creatorId: delivery.creatorId },
  });
  observation.permitted = canReplace(delivery, candidate, observation.previous);
  return observation;
}

// Only the exceptional handoff needs a second delivery lock. Acquire it before
// the candidate and hold it to commit, so a retry cannot reopen the old owner.
async function lockPreviousOwner(tx, delivery, observation) {
  const previous = observation.previous;
  if (!previous) return true;
  const [row] = await tx.$queryRawUnsafe(
    'SELECT * FROM "AutomationDelivery" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "id"=$3 FOR SHARE',
    delivery.agencyId, delivery.creatorId, previous.id,
  );
  return !!row && row.status === previous.status && row.generation === previous.generation &&
    row.leaseRevision === previous.leaseRevision && row.writeCommitRevision === previous.writeCommitRevision &&
    canReplace(delivery, observation.candidate, row) === observation.permitted;
}

function claimIdentityWhere(delivery) {
  const { agencyId, creatorId, moduleKey, actionType, originKind, targetId, fanId, idempotencyKey, payload, createdAt } = delivery;
  return { agencyId, creatorId, moduleKey, actionType, originKind, targetId, fanId, idempotencyKey, createdAt,
    payload: { equals: payload }, ...deliveryOutcomeSnapshotWhere(delivery) };
}

module.exports = { observeCandidateClaim, lockPreviousOwner, claimIdentityWhere, CandidateClaimConflict };
