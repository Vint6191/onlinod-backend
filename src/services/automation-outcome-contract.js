"use strict";

// User control governs new work. An unresolved external effect is a separate
// obligation and must stay claimable even while the originating module is off.
const UNKNOWN = "OUTCOME_UNKNOWN_RECONCILE";
function deliveryRequiresReconciliation(delivery) {
  return delivery?.status === "RECONCILE_REQUIRED"
    || delivery?.failureCategory === UNKNOWN
    || String(delivery?.result?.outcomeState || "").toUpperCase() === "RECONCILE_REQUIRED";
}
function unresolvedDeliveryWhere() {
  return { OR: [
    { status: "RECONCILE_REQUIRED" },
    { failureCategory: UNKNOWN },
    { result: { path: ["outcomeState"], equals: "RECONCILE_REQUIRED" } },
  ] };
}
function deliveryOutcomeSnapshotWhere(delivery) {
  // Match the observed outcome atomically. NOT over nullable JSON paths has
  // SQL three-valued semantics and would also exclude healthy missing markers.
  return { failureCategory: delivery.failureCategory ?? null,
    result: { equals: delivery.result ?? require("@prisma/client").Prisma.JsonNull } };
}

const MAX_RECONCILIATION_WAIT_MS = 30 * 60_000;
function reconciliationStartedAt(delivery, now = new Date()) {
  const result = delivery?.result || {};
  // Legacy control-corrupted rows get one bounded opportunity to read the
  // provider after adoption. Their original commit time stays intact.
  const value = result.controlRecoveryVersion === 1 && result.controlRecoveredAt
    ? result.controlRecoveredAt : delivery?.writeCommitAt || result.reconciliationStartedAt || delivery?.updatedAt || now;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : now;
}
function reconciliationWindowExpired(delivery, now = new Date()) {
  return now.getTime() - reconciliationStartedAt(delivery, now).getTime() >= MAX_RECONCILIATION_WAIT_MS;
}

module.exports = { MAX_RECONCILIATION_WAIT_MS, reconciliationStartedAt, reconciliationWindowExpired, deliveryRequiresReconciliation, unresolvedDeliveryWhere, deliveryOutcomeSnapshotWhere };
