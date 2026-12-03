"use strict";

const { lockDbAdvisoryXact } = require("./db-transaction-service");
const { lockBillingWriteAdmission } = require("./billing-write-admission-service");
const { lockAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");

function failure(code) { return Object.assign(new Error(code), { code, status: 409 }); }

// A delivery is a historical receipt; it may finish after its workflow has
// advanced. Only its exact generation may project into the live candidate.
function sfsCandidateWhere(delivery, { includeCompleted = false } = {}) {
  return {
    id: typeof delivery?.payload?.candidateId === "string" ? delivery.payload.candidateId.trim().slice(0,160) : "",
    agencyId: delivery?.agencyId || "", creatorId: delivery?.creatorId || "",
    generation: Number.isSafeInteger(delivery?.generation) ? delivery.generation : -1,
    ...(includeCompleted ? {} : { completedAt: null, state: { not: "COMPLETED" } }),
  };
}

// This is the order of durable intents, not the arrival order of OF receipts.
// Scan action ordinals are assigned once, in the same transaction that enqueues
// the actions. A legacy sibling with no provable order cannot take over latest.
function sfsDeliveryStage(delivery) {
  return delivery?.actionType === "SFS_FOLLOW_TARGET" ? 10
    : delivery?.actionType === "SFS_UNFOLLOW_TARGET" ? 40
      : ["SFS_COMMENT_POST", "SFS_LIKE_COMMENT"].includes(delivery?.actionType) ? 30 : -1;
}
function sfsPhaseStage(phase) {
  return ({ DISCOVERY: 0, FOLLOW: 10, SCAN: 20, ACTIONS: 30, UNFOLLOW: 40, DONE: 50 })[phase] ?? 0;
}
function sfsActionOrdinal(delivery) {
  const value = delivery?.payload?.sfsActionOrdinal;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
async function readSfsProjectionAuthority(db, delivery, { includeCompleted = false } = {}) {
  const candidate = await db.sfsTargetCandidate.findUnique({ where: sfsCandidateWhere(delivery, { includeCompleted }) });
  if (!candidate) return null;
  const stage = sfsDeliveryStage(delivery);
  if (stage < 0 || stage < sfsPhaseStage(candidate.phase)) return null;
  const ordinal = sfsActionOrdinal(delivery);
  if (candidate.latestDeliveryId && candidate.latestDeliveryId !== delivery.id) {
    const stored = candidate.metadata?.sfsLatestProjection;
    const stamp = stored?.deliveryId === candidate.latestDeliveryId && stored?.generation === delivery.generation ? stored : null;
    const latest = stamp ? null : await db.automationDelivery.findFirst({ where: {
      id: candidate.latestDeliveryId, agencyId: delivery.agencyId, creatorId: delivery.creatorId,
      moduleKey: "sfs", generation: delivery.generation,
    } });
    if (latest && latest.payload?.candidateId !== candidate.id) return null;
    const latestStage = stamp?.stage ?? sfsDeliveryStage(latest || { actionType: candidate.latestActionType });
    const latestOrdinal = stamp?.ordinal ?? sfsActionOrdinal(latest);
    if (stage < latestStage || (stage === latestStage
      && !(ordinal !== null && latestOrdinal !== null && ordinal > latestOrdinal))) return null;
    // Retention does not erase the durable workflow phase. A later cleanup
    // can advance it, but a missing same-phase owner proves no sibling order.
    if (!stamp && !latest && stage <= Math.max(latestStage, sfsPhaseStage(candidate.phase))) return null;
  }
  return {
    candidate,
    where: { ...sfsCandidateWhere(delivery, { includeCompleted }), latestDeliveryId: candidate.latestDeliveryId, phase: candidate.phase },
    metadata: { ...(candidate.metadata && typeof candidate.metadata === "object" && !Array.isArray(candidate.metadata) ? candidate.metadata : {}),
      sfsLatestProjection: { deliveryId: delivery.id, generation: delivery.generation, stage, ordinal } },
  };
}

// Reuse the existing creator control fence. Lifecycle and billing precede the
// creator row; the creator fence precedes candidate, member, job and delivery.
// Workspace control holds the same fence exclusively and projects failures in
// that transaction without reacquiring creator row locks after business rows.
async function lockSfsScope(db,{agencyId,creatorId}) {
  if (!db?.$queryRawUnsafe || typeof db.$transaction === "function") throw failure("SFS_MUTATION_TRANSACTION_REQUIRED");
  if (!agencyId || !creatorId) throw failure("SFS_MUTATION_SCOPE_REQUIRED");
  await lockBillingWriteAdmission({db,agencyId});
  const rows = await db.$queryRawUnsafe('SELECT "id","agencyId","remoteId","deletedAt" FROM "CreatorAccount" WHERE "id"=$1 AND "agencyId"=$2 FOR SHARE',creatorId,agencyId);
  await lockAutomationWriteCommitFence({db,agencyId,creatorId});
  return rows[0] || null;
}

// Settlement takes candidate rows before delivery rows. Control projection is
// serialized by the enclosing creator/workspace fence, which must already be held.
async function lockSfsCandidateBatch(db, deliveries, { allowMissing = false } = {}) {
  if (!Array.isArray(deliveries) || deliveries.length > 500) throw failure("SFS_MUTATION_BATCH_INVALID");
  const rows = deliveries.filter(d => d?.moduleKey === "sfs");
  if (!rows.length) return;
  if (!db?.$queryRawUnsafe || typeof db.$transaction === "function") throw failure("SFS_MUTATION_TRANSACTION_REQUIRED");
  const scopes = new Map();
  for (const row of rows) {
    const id = row.payload?.candidateId;
    if (typeof id !== "string" || !id || !row.agencyId || !row.creatorId) {
      if (allowMissing) continue;
      throw failure("SFS_MUTATION_CANDIDATE_REQUIRED");
    }
    const prior = scopes.get(id);
    if (prior && (prior.agencyId !== row.agencyId || prior.creatorId !== row.creatorId)) throw failure("SFS_MUTATION_SCOPE_CONFLICT");
    scopes.set(id, { id, agencyId: row.agencyId, creatorId: row.creatorId });
  }
  if (!scopes.size) return;
  const found = await db.$queryRawUnsafe(`SELECT k."id",k."agencyId",k."creatorId",k."targetUserId" FROM "SfsTargetCandidate" k
    JOIN jsonb_to_recordset($1::jsonb) AS s(id text,"agencyId" text,"creatorId" text)
      ON k."id"=s.id AND k."agencyId"=s."agencyId" AND k."creatorId"=s."creatorId"
    ORDER BY k."id" FOR UPDATE OF k`, JSON.stringify([...scopes.values()]));
  if (!allowMissing && found.length !== scopes.size) throw failure("PHASE7_SFS_OWNER_UNPROVEN");
  const byId = new Map(found.map(k => [k.id,k]));
  for (const row of rows) if (row.actionType === 'SFS_UNFOLLOW_TARGET' && row.payload?.legacyMigration === true) {
    const candidate = byId.get(row.payload.candidateId);
    if (!candidate || candidate.targetUserId !== row.targetId || row.fanId !== row.targetId) throw failure("PHASE7_SFS_OWNER_UNPROVEN");
  }
}

async function lockSfsDeliveryMutation(db, delivery) {
  if (delivery?.moduleKey !== "sfs") return;
  await lockSfsScope(db,delivery);
  if (delivery.actionType === "SFS_UNFOLLOW_TARGET" && delivery.payload?.legacyMigration === true) {
    await lockDbAdvisoryXact({ db, key: `p14:sfs-target:${delivery.agencyId}:${delivery.creatorId}:${delivery.targetId}` });
  }
  // Current malformed/orphaned queue rows still need their normal invalid_target
  // transition. Only legacy obligations require a proven candidate before any
  // mutation; current projections are always constrained to agency + creator.
  await lockSfsCandidateBatch(db,[delivery], { allowMissing: !(delivery.actionType === "SFS_UNFOLLOW_TARGET" && delivery.payload?.legacyMigration === true) });
}
async function lockSfsJobMutation(db,job) {
  if (['sfs_target_discovery','sfs_target_scan'].includes(job?.jobKey)) await lockSfsScope(db,job);
}
module.exports = { lockSfsScope, lockSfsCandidateBatch, lockSfsDeliveryMutation, lockSfsJobMutation, sfsCandidateWhere, readSfsProjectionAuthority };
