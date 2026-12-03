"use strict";

const cleanup = require("./sfs-cleanup-contract");
const { hasMassCurrentDebt } = require("./mass-delivery-contract");

const SFS_MODULE_KEY = "sfs";
const SFS_FOLLOW_TARGET_ACTION_TYPE = "SFS_FOLLOW_TARGET";

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function clean(value) {
  const text = String(value ?? "").trim();
  return text || null;
}

function isSfsFollowProof(row) {
  return row?.moduleKey === SFS_MODULE_KEY && row?.actionType === SFS_FOLLOW_TARGET_ACTION_TYPE;
}

function isBumpSendProof(row) {
  return row?.moduleKey === "bumps" && row?.actionType === "SEND_MESSAGE";
}

// Callers that delete must hold the model write fence through this check and
// DELETE. The fan pointer and cleanup source id identify the original episode;
// a copied cleanup payload is not independent authority to delete its message.
async function findProtectedBumpSendIds({ db, rows = [] } = {}) {
  if (!Array.isArray(rows) || rows.length > 500) throw new TypeError("Invalid bounded Bump proof selection");
  const relevant = rows.filter(isBumpSendProof);
  const protectedIds = new Set();
  const manifest = [];
  for (const row of relevant) {
    if (!clean(row.id) || !clean(row.agencyId) || !clean(row.creatorId) || !clean(row.fanId) || !db?.$queryRawUnsafe) {
      protectedIds.add(row.id);
    } else {
      manifest.push({ id: row.id, agencyId: row.agencyId, creatorId: row.creatorId, fanId: row.fanId });
    }
  }
  if (!manifest.length) return protectedIds;
  // OFFSET 0 preserves the correlated indexed probes. Without it PostgreSQL
  // can replace EXISTS with a hashed subplan scanning every fan state.
  const held = await db.$queryRawUnsafe(`
    SELECT s.id FROM jsonb_to_recordset($1::jsonb)
      AS s(id text, "agencyId" text, "creatorId" text, "fanId" text)
    WHERE EXISTS (
      SELECT 1 FROM "AutomationBumpFanState" f
      WHERE f."agencyId"=s."agencyId" AND f."creatorId"=s."creatorId" AND f."fanId"=s."fanId"
        AND f."pendingDeliveryId"=s.id OFFSET 0
    ) OR EXISTS (
      SELECT 1 FROM "AutomationDelivery" c
      WHERE c."agencyId"=s."agencyId" AND c."creatorId"=s."creatorId" AND c."fanId"=s."fanId"
        AND c."moduleKey"='bumps' AND c."actionType"='DELETE_MESSAGE' AND c."originKind"='AUTOMATION'
        AND c."payload"->>'sourceDeliveryId'=s.id
        AND (c."status" NOT IN ('COMPLETED','FAILED','SKIPPED','CANCELED')
          OR c."failureCategory"='OUTCOME_UNKNOWN_RECONCILE'
          OR c."failureCode"='outcome_unresolved_do_not_retry'
          OR c."result"->>'outcomeState' IN ('RECONCILE_REQUIRED','UNRESOLVED_DO_NOT_RETRY')) OFFSET 0
    )`, JSON.stringify(manifest));
  for (const row of held) protectedIds.add(row.id);
  return protectedIds;
}

function sfsCandidateId(row) {
  return clean(object(row?.payload).candidateId);
}

function candidateNoLongerNeedsFollowProof(candidate, row) {
  if (!candidate) return true;
  if (candidate.completedAt || candidate.state === "COMPLETED") return true;
  if (candidate.usedForever === true) return true;

  const metadata = object(candidate.metadata);

  if (Number(candidate.generation) !== Number(row?.generation)) return true;

  // Current-generation cleanup carries the same proof in both the candidate and
  // the cleanup delivery. createSafetyUnfollow writes the cleanup first and the
  // candidate metadata second in the delivery settlement transaction, so this
  // marker is monotonic and means the original FOLLOW receipt is no longer a
  // runtime dependency.
  return metadata.followEffectOwnership === "OWNED"
    && clean(metadata.followEffectDeliveryId) === clean(row?.id);
}

/** Retention preserves current MASS debt and live SFS/Bump cleanup proofs. */
async function partitionAutomationDeliveryHardDeleteCandidates({ db, rows = [] } = {}) {
  const all = Array.isArray(rows) ? rows.filter(Boolean) : [];
  const bumpProtected = await findProtectedBumpSendIds({ db, rows: all });
  const protectedDebt = row => bumpProtected.has(row.id) || hasMassCurrentDebt(row) || (cleanup.isCleanup(row) && !cleanup.isSettledCleanup(row));
  const massProtected = all.filter(protectedDebt);
  const remaining = all.filter(row => !protectedDebt(row));
  const input = remaining;
  const relevant = input.filter(isSfsFollowProof);
  if (!relevant.length) return { deletable: input, protected: massProtected };

  if (!db?.sfsTargetCandidate?.findMany) {
    return {
      deletable: input.filter((row) => !isSfsFollowProof(row)),
      protected: [...massProtected, ...relevant],
    };
  }

  const candidateIds = [...new Set(relevant.map(sfsCandidateId).filter(Boolean))];
  const candidates = candidateIds.length
    ? await db.sfsTargetCandidate.findMany({
        where: { id: { in: candidateIds } },
        select: {
          id: true,
          generation: true,
          state: true,
          usedForever: true,
          completedAt: true,
          metadata: true,
          agencyId: true, creatorId: true, targetUserId: true, safetyUnfollowDeliveryId: true,
        },
      })
    : [];
  const byId = new Map((candidates || []).map((candidate) => [candidate.id, candidate]));

  const deletable = [];
  const protectedRows = [...massProtected];
  for (const row of input) {
    if (!isSfsFollowProof(row)) {
      deletable.push(row);
      continue;
    }
    const candidateId = sfsCandidateId(row);
    // A malformed historical SFS row cannot prove that no cleanup depends on
    // it, so keep it. A valid id with no candidate has no live SFS consumer.
    if (!candidateId) {
      protectedRows.push(row);
      continue;
    }
    const candidate = byId.get(candidateId);
    let safe = candidateNoLongerNeedsFollowProof(candidate, row);
    if (safe) deletable.push(row); else protectedRows.push(row);
  }
  return { deletable, protected: protectedRows };
}

module.exports = {
  isBumpSendProof,
  findProtectedBumpSendIds,
  isSfsFollowProof,
  sfsCandidateId,
  candidateNoLongerNeedsFollowProof,
  partitionAutomationDeliveryHardDeleteCandidates,
};
