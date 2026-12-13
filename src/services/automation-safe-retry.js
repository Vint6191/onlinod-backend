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

// Exclusions come from the server-side receipt chain, never from an arbitrary
// list of client-supplied ids. Exclude visited rows, not a range of timestamps:
// a newly arriving failure may sort before the previous page.
function safeRetryWhere(agencyId, creatorId, input) {
  return {
    agencyId, creatorId, originKind: "AUTOMATION", status: "FAILED",
    failureCategory: { in: SAFE_RETRY_CATEGORIES },
    ...(input.moduleKey ? { moduleKey: input.moduleKey } : {}),
    ...(input.excludeIds?.length ? { id: { notIn: input.excludeIds } } : {}),
  };
}

// Prisma expands notIn to one bind per id and cannot split a negated filter.
// For long series bind the complete exclusion set as a single PostgreSQL array.
// Both the page and count share this predicate. Only fixed SQL fragments are used.
const longSeriesWhere = `FROM "AutomationDelivery"
  WHERE "agencyId"=$1 AND "creatorId"=$2 AND "originKind"='AUTOMATION' AND "status"='FAILED'
    AND "failureCategory"=ANY($3::text[]) AND ($4::text IS NULL OR "moduleKey"=$4)
    AND "id"<>ALL($5::text[])`;
const longSeriesArgs = (agencyId, creatorId, input) =>
  [agencyId, creatorId, SAFE_RETRY_CATEGORIES, input.moduleKey || null, input.excludeIds];
const longSeries = input => input.excludeIds?.length > 8000;

async function safeRetryCount(db, agencyId, creatorId, input) {
  if (!longSeries(input)) return db.automationDelivery.count({ where: safeRetryWhere(agencyId, creatorId, input) });
  const [row] = await db.$queryRawUnsafe(`SELECT count(*) AS n ${longSeriesWhere}`,
    ...longSeriesArgs(agencyId, creatorId, input));
  return Number(row.n);
}

async function safeRetryPage(db, agencyId, creatorId, input) {
  const rows = longSeries(input) ? await db.$queryRawUnsafe(
    `SELECT ${Object.keys(observedFields).map(key => `"${key}"`).join(",")}, result
       ${longSeriesWhere} ORDER BY "updatedAt" ASC, "id" ASC LIMIT $6`,
    ...longSeriesArgs(agencyId, creatorId, input), input.limit || 100,
  ) : await db.automationDelivery.findMany({
    where: safeRetryWhere(agencyId, creatorId, input),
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

module.exports = { safeRetryWhere, safeRetryCount, safeRetryPage, safeRetryGuard, retryConflict };
