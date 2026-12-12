"use strict";

const { SAFE_RETRY_CATEGORIES } = require("./automation-failure-taxonomy");

// These scalar fields describe one failure of one delivery. The digest of the
// page also records the outcome marker, without serializing the whole receipt.
const observedFields = {
  id: true, agencyId: true, creatorId: true, originKind: true,
  moduleKey: true, actionType: true, targetId: true, fanId: true, status: true,
  generation: true, leaseRevision: true, writeCommitRevision: true,
  failureCategory: true, failureCode: true, updatedAt: true,
};

async function safeRetryPage(db, agencyId, creatorId, input) {
  const rows = await db.automationDelivery.findMany({
    where: {
      agencyId, creatorId, originKind: "AUTOMATION", status: "FAILED",
      failureCategory: { in: SAFE_RETRY_CATEGORIES },
      ...(input.moduleKey ? { moduleKey: input.moduleKey } : {}),
    },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: input.limit || 100,
    select: { ...observedFields, result: true },
  });
  return rows.map(({ result, ...row }) => ({
    ...row, updatedAt: row.updatedAt.toISOString(), outcomeState: result?.outcomeState ?? null,
  }));
}

function retryConflict() {
  return Object.assign(new Error("Retry selection changed; refresh before starting another action"), {
    code: "OPERATION_VERSION_CONFLICT", status: 409,
  });
}

function safeRetryGuard(expected, delivery) {
  if (!expected) return {};
  const { outcomeState, ...where } = expected;
  if (!delivery || (delivery.result?.outcomeState ?? null) !== outcomeState) throw retryConflict();
  for (const field of Object.keys(observedFields)) {
    const actual = field === "updatedAt" ? delivery.updatedAt.toISOString() : delivery[field];
    if (actual !== where[field]) throw retryConflict();
  }
  return where;
}

module.exports = { safeRetryPage, safeRetryGuard, retryConflict };
