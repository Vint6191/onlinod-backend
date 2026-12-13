"use strict";

const { ACTIVE_WRITE_WORKFLOW_STATUSES } = require("./automation-delivery-statuses");
const { queueStateWhere } = require("./automation-status-service");

// Queue size counts durable rows, including paused and delayed work. Its
// displayed subsets use exactly the same lease clock and filters as Queue.
function queueTotal(groups) {
  return groups.reduce((sum, row) =>
    ACTIVE_WRITE_WORKFLOW_STATUSES.includes(row.status) ? sum + row._count._all : sum, 0);
}

function queueWhere(scope, now, bucket) {
  const base = { ...scope, originKind: "AUTOMATION" };
  if (bucket === "TOTAL") return { ...base, status: { in: ACTIVE_WRITE_WORKFLOW_STATUSES } };
  if (bucket === "CLAIMED" || bucket === "STARTED") {
    const status = bucket === "CLAIMED" ? "CLAIMED" : { in: ["RUNNING", "COMMITTING"] };
    return { ...base, status, AND: [queueStateWhere("RUNNING", now)] };
  }
  return { ...base, ...queueStateWhere(bucket, now) };
}

function moduleQueueCounts(db, scope, now) {
  return (bucket, actionType) => db.automationDelivery.count({
    where: queueWhere(actionType ? { ...scope, actionType } : scope, now, bucket),
  });
}

module.exports = { queueTotal, queueWhere, moduleQueueCounts };
