"use strict";

const { safeRetryCount, safeRetryGuard, retryConflict } = require("./automation-safe-retry");

// Only these business decisions are local to a delivery. In particular,
// access loss, changed selection, CAS failure, broken contracts, timeouts
// and unexpected database errors must roll back the management command.
const rowRejections = new Set([
  "DELIVERY_UNSAFE_RETRY", "DELIVERY_RECONCILIATION_REQUIRED", "DELIVERY_NOT_RETRYABLE",
  "AUTOMATION_PAUSING", "workspace_disabled", "creator_disabled", "module_disabled",
  "LIKE_DECISION_CHANGED", "PHASE7_SFS_OWNER_UNPROVEN", "SFS_MUTATION_CANDIDATE_REQUIRED",
]);

function activeTargetCollision(error) {
  const target = error?.meta?.target;
  return error?.code === "P2002" && (target === "AutomationDelivery_active_target_unique" ||
    (Array.isArray(target) && target.join(",") === "creatorId,moduleKey,actionType,targetId"));
}

function rowResult(row, outcome, code, reason = code, status = row.status) {
  return { deliveryId: row.id, status, outcome, code, reason };
}

function classifyRetry(row, value) {
  const d = value?.delivery;
  if (d?.id !== row.id || !value.ok) throw retryConflict();
  if (["fan_daily_limit", "daily_limit"].includes(value.skippedReason) && d.status === row.status)
    return rowResult(row, "SKIPPED", value.skippedReason);
  if (!value.duplicate && d.status === "QUEUED") {
    return rowResult(row, "APPLIED", "queued", "queued", d.status);
  }
  if (value.duplicate && ["COMPLETED", "SKIPPED"].includes(d.status)) {
    const code = d.status === "COMPLETED" ? "already_liked" : "already_followed";
    return rowResult(row, "SKIPPED", code, code, d.status);
  }
  throw retryConflict();
}

// The batch owns only cross-row ambiguity. The single-row path rechecks
// ownership and a possible NOD_257 handoff under the same creator fence.
async function followBackDecisions(db, agencyId, creatorId, rows) {
  const byFan = new Map();
  const decisions = new Map();
  for (const row of rows) {
    if (row.moduleKey !== "follow_back") continue;
    const fanId = row.targetId || row.fanId;
    if (!fanId) {
      decisions.set(row.id, rowResult(row, "REJECTED", "DELIVERY_UNSAFE_RETRY", "invalid_target"));
      continue;
    }
    if (!byFan.has(fanId)) byFan.set(fanId, []);
    byFan.get(fanId).push(row);
  }
  if (!byFan.size) return decisions;
  const candidates = await db.followBackCandidate.findMany({
    where: { agencyId, creatorId, fanId: { in: [...byFan.keys()] } },
    select: { fanId: true, latestDeliveryId: true, generation: true, blocked: true, ignored: true },
  });
  const owners = new Map(candidates.map(c => [c.fanId, c]));
  for (const [fanId, group] of byFan) {
    const candidate = owners.get(fanId);
    const generation = candidate?.generation ?? Math.max(...group.map(r => r.generation));
    const ambiguous = !candidate?.latestDeliveryId && group.filter(r => r.generation === generation).length > 1;
    // A predecessor selected for retry in this very page cannot also be
    // treated as closed for a NOD_257 handoff. Decide before the first write.
    const retryingOwner = group.some(row => row.id === candidate?.latestDeliveryId && row.generation === generation);
    for (const row of group) {
      const stale = generation !== row.generation || (retryingOwner && row.id !== candidate.latestDeliveryId);
      const reason = stale ? "stale_candidate" : candidate?.blocked ? "blocked" : candidate?.ignored ? "ignored"
        : ambiguous ? "ambiguous_target" : null;
      if (reason) decisions.set(row.id, rowResult(row, "REJECTED", "DELIVERY_UNSAFE_RETRY", reason));
    }
  }
  return decisions;
}

async function retryOne(db, owner, agencyId, actorUserId, row) {
  // The owner can detect loss of projection authority AFTER it updates the
  // delivery. Undo that entire item before accepting a local rejection.
  await db.$executeRawUnsafe("SAVEPOINT automation_retry_item");
  let result;
  try {
    const value = await owner.retryActionDelivery({
      db, agencyId, actorUserId, deliveryId: row.id, expectedRetry: row,
    });
    result = classifyRetry(row, value);
  } catch (error) {
    if (activeTargetCollision(error) || (error?.code === "DELIVERY_TARGET_ACTIVE" && error.status === 409)) {
      result = rowResult(row, "SKIPPED", "active_delivery");
    } else if (rowRejections.has(error?.code) && error.status === 409) {
      result = rowResult(row, "REJECTED", error.code, error.reason || error.code);
    } else {
      throw error;
    }
    await db.$executeRawUnsafe("ROLLBACK TO SAVEPOINT automation_retry_item");
  }
  await db.$executeRawUnsafe("RELEASE SAVEPOINT automation_retry_item");
  return result;
}

// Rows declined without an UPDATE are just as much a part of the approved
// page. Lock and compare them before committing the accepted neighbours.
async function checkUnchangedRows(db, agencyId, creatorId, rows, results) {
  const unchanged = rows.filter((row, i) => results[i].status === row.status);
  if (!unchanged.length) return;
  const locked = await db.$queryRawUnsafe(
    `SELECT "id","agencyId","creatorId","originKind","moduleKey","actionType","targetId","fanId","status",
            "generation","leaseRevision","writeCommitRevision","failureCategory","failureCode","updatedAt",
            jsonb_build_object('outcomeState',result->'outcomeState') AS result
       FROM "AutomationDelivery"
      WHERE "agencyId"=$1 AND "creatorId"=$2 AND "id"=ANY($3::text[])
      ORDER BY id FOR UPDATE`, agencyId, creatorId, unchanged.map(row => row.id),
  );
  const byId = new Map(locked.map(row => [row.id, row]));
  for (const row of unchanged) safeRetryGuard(row, byId.get(row.id));
}

async function executeRetryBatch({ db, agencyId, creatorId, actorUserId, rows, input }) {
  const owner = require("./automation-action-delivery-service");
  const exclusions = await followBackDecisions(db, agencyId, creatorId, rows);
  const results = [];
  for (const row of rows) {
    results.push(exclusions.get(row.id) || await retryOne(db, owner, agencyId, actorUserId, row));
  }
  await checkUnchangedRows(db, agencyId, creatorId, rows, results);
  const excludeIds = [...(input.excludeIds || []), ...rows.map(r => r.id)];
  const remaining = await safeRetryCount(db, agencyId, creatorId, { ...input, excludeIds });
  return { results, remaining, hasMore: remaining > 0 };
}

module.exports = { executeRetryBatch };
