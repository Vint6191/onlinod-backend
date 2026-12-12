"use strict";

const { runDbTransaction } = require("./db-transaction-service");
const { lockAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");
const {
  lockAgencyPipelineLifecycle, lockCreatorPipelineLifecycle,
  submissionAllowsNewPipelineWork, normalizedSettlementMediaIds,
  hasCurrentVaultSettlement, customAssetMatchesPipelineProjection,
  customSubmissionExternalEffectConvergence,
} = require("./custom-content-pipeline-authority-service");
const { WORK_CLASS, lockDomainWorkClaimForCommit, ackDomainWorkClaim, yieldDomainWorkClaim } = require("./domain-work-authority-service");

const WORK = WORK_CLASS.CUSTOM_SOURCE_PIPELINE;
const result = (reason, orderId = null, extra = {}) => ({ eligible: false, changed: 0, reason, orderId, ...extra });

// This path owns no provider actions. Only an existing, settled CUSTOM projection
// with *all* other readiness predicates intact may be repaired by changing price.
function classifyPriceProjection(submission, order, assets) {
  const orderId = submission?.customOrderId;
  if (!orderId || !order || !submissionAllowsNewPipelineWork(submission, order)) return "NOT_LIVE";
  if (!hasCurrentVaultSettlement(submission)) return "VAULT_PROOF_REQUIRED";
  const media = normalizedSettlementMediaIds(submission.ofMediaIds);
  if (!media.length || media.length !== submission.ofMediaIds.length
    || media.length !== submission.telegramMessageIds.length) return "INCOMPLETE";
  const byId = new Map(assets.map(a => [a.mediaId, a]));
  for (const id of media) {
    const asset = byId.get(id);
    if (!asset || asset.creatorId !== submission.creatorId || asset.agencyId !== submission.agencyId
        || !customAssetMatchesPipelineProjection(submission, { ...asset, customFullPriceCents: order.priceCents }, order)) {
      return "NOT_PRICE_ONLY";
    }
  }
  return media.some(id => byId.get(id).customFullPriceCents !== order.priceCents) ? "PRICE_MISMATCH" : "CURRENT";
}

async function evaluate({ db, agencyId, submissionId, now, item, ownerToken, write }) {
  const pointer = await db.customContentSubmission.findFirst({
    where: { agencyId, id: submissionId }, select: { creatorId: true, customOrderId: true },
  });
  if (!pointer?.customOrderId) return result("NOT_LIVE");
  const { creatorId, customOrderId: orderId } = pointer;
  if (write) {
    // Match CustomOrder admission order. Read the business rows anew after
    // waiting. The initial pointer above is used for locating locks only.
    const agency = await lockAgencyPipelineLifecycle({ db, agencyId, allowDeleted: true });
    if (agency.deletedAt) return result("RETIRED", orderId);
    const creator = await lockCreatorPipelineLifecycle({ db, agencyId, creatorId, allowDeleted: true });
    if (creator.deletedAt) return result("RETIRED", orderId);
    await lockAutomationWriteCommitFence({ db, agencyId, creatorId });
    await db.$queryRawUnsafe('SELECT id FROM "CustomOrder" WHERE "agencyId"=$1 AND "creatorId"=$2 AND id=$3 FOR SHARE', agencyId, creatorId, orderId);
    await db.$queryRawUnsafe('SELECT id FROM "CustomContentSubmission" WHERE "agencyId"=$1 AND id=$2 FOR UPDATE', agencyId, submissionId);
  }
  const submission = await db.customContentSubmission.findFirst({
    where: { id: submissionId, agencyId, creatorId, customOrderId: orderId, creator: { is: { deletedAt: null } }, agency: { is: { deletedAt: null } } },
    include: { customOrder: { select: { id: true, agencyId: true, creatorId: true, type: true, status: true, fanDeliveredAt: true,
      priceCents: true, deliveryMessageIds: true, deliverySentMediaIds: true } } },
  });
  const order = submission?.customOrder;
  if (!order || order.agencyId !== agencyId || order.creatorId !== creatorId) return result("NOT_LIVE", orderId);
  // The one-time historical repair is restricted to approved deliveries.
  // Approval may have changed since the CLI read its page of candidates.
  if (!item && (submission.reviewStatus !== "APPROVED" || !submission.reviewedAt)) return result("NOT_APPROVED", orderId);
  const ids = normalizedSettlementMediaIds(submission.ofMediaIds);
  if (!ids.length || ids.length > 200) return result("INCOMPLETE", orderId);
  if (write) {
    await db.$queryRawUnsafe('SELECT "id" FROM "CreatorMediaAsset" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "mediaId"=ANY($3::text[]) ORDER BY "id" FOR UPDATE', agencyId, creatorId, ids);
  }

  const key = { agencyId, workClass: WORK, objectType: "CustomContentSubmission", objectId: submissionId };
  if (item) {
    const ownership = await lockDomainWorkClaimForCommit({ db, item, ownerToken, fallbackNow: now });
    if (!ownership.current || Object.keys(key).some(field => ownership.item[field] !== key[field])) {
      return result("STALE", orderId, { handled: true });
    }
    if (ownership.newerRevision) {
      await yieldDomainWorkClaim({ db, item, ownerToken, fallbackNow: now });
      return result("SUPERSEDED", orderId, { handled: true });
    }
  } else {
    // The operator's one-time repair never steals or settles existing work.
    if (write) await db.$queryRawUnsafe(
      'SELECT id FROM "DomainWorkItem" WHERE "agencyId"=$1 AND "workClass"=$2 AND "objectType"=$3 AND "objectId"=$4 FOR UPDATE',
      agencyId, WORK, key.objectType, submissionId);
    const work = await db.domainWorkItem.findFirst({ where: key, select: { state:true, isOutstanding:true, requestedRevision:true, completedRevision:true } });
    if (work && (work.state !== "DONE" || work.isOutstanding || work.requestedRevision !== work.completedRevision)) return result("SOURCE_PENDING", orderId);
  }
  const assets = await db.creatorMediaAsset.findMany({
    where: { agencyId, creatorId, mediaId: { in: ids } },
    select: { id: true, agencyId: true, creatorId: true, mediaId: true, customOrderId: true, customSubmissionId: true,
      customFullPriceCents: true, source: true, catalogActive: true, sortingStatus: true, folderIds: true, metadataUpdatedAt: true },
  });
  const reason = classifyPriceProjection(submission, order, assets);
  if (reason !== "PRICE_MISMATCH" && !(item && reason === "CURRENT")) return result(reason, orderId);
  const stale = assets.filter(asset => asset.customFullPriceCents !== order.priceCents);
  if (stale.length) {
    const effects = await customSubmissionExternalEffectConvergence({ db, agencyId, submission, order });
    // A precommit payload is rechecked against the repaired price on admission.
    // Backfill is stricter and leaves even those orders to the live application.
    if (effects.unresolved.length || effects.completedUnprojected.length || (!item && effects.precommit.length)) {
      if (item) await yieldDomainWorkClaim({ db, item, ownerToken, availableAt: new Date(now.getTime()+60000), fallbackNow: now });
      return result("EXTERNAL_PENDING", orderId, { handled: !!item });
    }
  }
  if (!write) return result(reason, orderId, { eligible: true });
  // No assignment, folder write, proof reset, retry, audit of a new delivery or
  // synthetic observation. Keep every operator-owned metadata field intact.
  for (const human of [true, false]) {
    const selected = stale.filter(a => !!a.metadataUpdatedAt === human).map(a => a.id);
    if (!selected.length) continue;
    const updated = await db.creatorMediaAsset.updateMany({
      where: { id: { in: selected }, agencyId, creatorId, source: "CUSTOM", customOrderId: orderId,
        customSubmissionId: submissionId, metadataUpdatedAt: human ? { not: null } : null },
      data: { customFullPriceCents: order.priceCents,
        ...(human ? {} : { idealPriceCents: order.priceCents, accessType: order.priceCents === 0 ? "free" : "paid" }) },
    });
    if (updated.count !== selected.length) throw Object.assign(new Error("Custom asset changed during price repair"), { code: "CUSTOM_CONTENT_LIBRARY_PROJECTION_RACE", status: 409 });
  }
  if (item) {
    const receipt = await ackDomainWorkClaim({ db, item, ownerToken, fallbackNow: now });
    if (!receipt.acknowledged) throw Object.assign(new Error("Source work expired during price repair"), { code: "CUSTOM_SUBMISSION_SOURCE_WORK_CLAIM_STALE", status: 409 });
  }
  return result(reason, orderId, { eligible: !!stale.length, changed: stale.length, handled: true });
}

function inspectCustomPriceProjection({ db, agencyId, submissionId }) {
  return evaluate({ db, agencyId, submissionId, write: false });
}
function repairCustomPriceProjection({ db, agencyId, submissionId, item = null, ownerToken = null, now = new Date() }) {
  return runDbTransaction(db, tx => evaluate({ db: tx, agencyId, submissionId, item, ownerToken, now, write: true }), { timeout: 15000 });
}

module.exports = { inspectCustomPriceProjection, repairCustomPriceProjection };
