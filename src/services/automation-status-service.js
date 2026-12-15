"use strict";
const { AUTOMATION_STATUS_LABELS } = require("./automation-status-contract");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { deliveryRequiresReconciliation, unresolvedDeliveryWhere, reconciliationStartedAt,
  MAX_RECONCILIATION_WAIT_MS } = require("./automation-outcome-contract");
const { withoutMarker } = require("./automation-result-filters");

const leased = ["CLAIMED", "RUNNING", "COMMITTING"];
const pending = ["QUEUED", "RETRY_SCHEDULED"];
const relationshipWait = "FOLLOW_RELATIONSHIP_REFRESH_PENDING";
const serverTime = db => dbAuthorityNow({db, fallbackNow: new Date()});
const time = value => value ? new Date(value).getTime() : NaN;

function waitingReason(row) {
  if (row.failureCode) return row.failureCode;
  if (row.actionType === "FOLLOW_FAN") return "waiting_return";
  if (["SFS_UNFOLLOW_TARGET", "DELETE_MESSAGE"].includes(row.actionType)) return "cleanup_delay";
  if (time(row.payload?.templateNotBefore) === time(row.notBefore)) return "template_delay";
  if (time(row.payload?.pacing?.notBefore) === time(row.notBefore)) return "write_pacing";
  return row.status === "RETRY_SCHEDULED" ? "retry_delay" : "scheduled";
}

// Read projection only. Never manufacture a receipt, release a lease or authorize a retry.
function deliveryPresentation(row, now) {
  const make = (status, reason = null, until = null, deadlineKind = null) => ({
    status, reason, until: until ? new Date(until).toISOString() : null, deadlineKind, serverNow: now.toISOString(),
  });
  const code = row.failureCode || null;
  if (row.status === "COMPLETED" && row.actionType === "LIKE_POST" &&
    [code,row.result?.code,row.result?.validationCode].includes("already_liked")) return make("ALREADY_LIKED");
  if (row.status === "FAILED" && (code === "outcome_unresolved_do_not_retry" ||
    row.result?.outcomeState === "UNRESOLVED_DO_NOT_RETRY")) return make("UNKNOWN","outcome_unresolved_do_not_retry");
  if (row.status === "PAUSED") return make("PAUSED",code || "control_paused");
  const live = time(row.claimUntil) > +now;
  const inFlight = leased.includes(row.status);
  const lostCommit = row.status === "COMMITTING" && !live;
  if (lostCommit || row.status === "RECONCILE_REQUIRED" ||
      (inFlight && row.status !== "COMMITTING" && deliveryRequiresReconciliation(row))) {
    const end = +reconciliationStartedAt(row,now) + MAX_RECONCILIATION_WAIT_MS;
    // Only the terminal compare-and-set may close the outcome as UNKNOWN.
    if (!live && end <= +now) return make("RECONCILE_REQUIRED","reconciliation_closing");
    const reason = lostCommit ? "write_outcome_unknown" :
      inFlight && !live ? "reconciliation_lease_lost" : code || "reconciliation";
    if (!live && time(row.notBefore) > +now && time(row.notBefore) < end)
      return make("RECONCILE_REQUIRED",reason,row.notBefore,"wait");
    return make("RECONCILE_REQUIRED",reason,live ? row.claimUntil : end,live ? "lease" : "reconciliation");
  }
  if (inFlight) return live
    ? make("RUNNING",row.status === "COMMITTING" ? "write_in_progress" : "lease_active",row.claimUntil,"lease")
    : make("WAITING","lease_expired");
  // This notBefore is the next maintenance poll. It never grants a worker
  // permission to claim. Keep the queue, module count and history in sync.
  if (pending.includes(row.status) && code === relationshipWait) {
    const end = time(row.result?.relationshipRecovery?.deadline);
    return end > 0 ? make("WAITING", code, end, "reconciliation") : make("WAITING", code);
  }
  if (pending.includes(row.status)) return time(row.notBefore) > +now
    ? make("WAITING",waitingReason(row),row.notBefore,"wait") : make("QUEUED");
  return Object.hasOwn(AUTOMATION_STATUS_LABELS,row.status) ? make(row.status,code) : make("UNRECOGNIZED",row.status);
}

// Filter before pagination. Explicit null branches are necessary for nullable JSON
// and SQL fields. The queue still owns unswept rows until their terminal CAS.
function queueStateWhere(status, now) {
  const active = {claimUntil:{gt:now}};
  const expired = {OR:[{claimUntil:null},{claimUntil:{lte:now}}]};
  const normal = {AND:[{status:{in:["CLAIMED","RUNNING"]}},
    {OR:[{failureCategory:null},{failureCategory:{not:"OUTCOME_UNKNOWN_RECONCILE"}}]},
    withoutMarker("outcomeState","RECONCILE_REQUIRED")]};
  switch (status) {
    case "RUNNING": return {AND:[active,{OR:[normal,{status:"COMMITTING"}]}]};
    case "WAITING": return {OR:[{status:{in:pending},OR:[{notBefore:{gt:now}},{failureCode:relationshipWait}]},
      {AND:[expired,normal]}]};
    case "QUEUED": return {status:{in:pending},notBefore:{lte:now},
      OR:[{failureCode:null},{failureCode:{not:relationshipWait}}]};
    case "RECONCILE_REQUIRED": return {OR:[{status},{AND:[{status:"COMMITTING"},expired]},
      {AND:[{status:{in:["CLAIMED","RUNNING"]}},unresolvedDeliveryWhere()]}]};
    default: return {status};
  }
}

// One bounded read for a page, scoped independently of candidate-provided IDs.
// Keep the candidate decision (e.g. BLOCKED) separate from its delivery.
async function presentCandidateDeliveries(db, agencyId, creatorId, moduleKey, items) {
  const ids = [...new Set(items.map(item=>item.latestDeliveryId).filter(Boolean))];
  const { candidateScreen } = require("./automation-screen-revision");
  const present = (item, owner, now) => ({
    ...item,
    expectedRevision: candidateScreen(creatorId, moduleKey, item, owner).revision,
    latestDeliveryPresentation: owner ? deliveryPresentation(owner,now) : null,
  });
  if (!ids.length) return items.map(item=>present(item, null));
  const rows = await db.automationDelivery.findMany({
    where:{agencyId,creatorId,moduleKey,originKind:"AUTOMATION",id:{in:ids}},
    select:{id:true,actionType:true,status:true,notBefore:true,claimUntil:true,failureCode:true,
      leaseRevision:true,generation:true,writeCommitRevision:true,
      failureCategory:true,writeCommitAt:true,updatedAt:true,payload:true,result:true},
  });
  const now = await serverTime(db);
  const byId = new Map(rows.map(row=>[row.id,row]));
  return items.map(item=>present(item, byId.get(item.latestDeliveryId), now));
}
module.exports = {serverTime,deliveryPresentation,queueStateWhere,presentCandidateDeliveries};
