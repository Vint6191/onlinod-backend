"use strict";

const { ACTIVE_WRITE_WORKFLOW_STATUSES } = require("./automation-delivery-statuses");
const { unresolvedDeliveryWhere, deliveryRequiresReconciliation } = require("./automation-outcome-contract");
const { observeCandidateClaim, CandidateClaimConflict } = require("./automation-candidate-claim");
const { lockAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");

const WAIT = "target_reconciliation_pending";
const UNKNOWN = "target_reconciliation_unresolved";
const SELECT = { id:true, status:true, failureCategory:true, result:true, writeCommitRevision:true };
const isFollowBack = d => d.moduleKey === "follow_back" && d.actionType === "FOLLOW_BACK";
const target = d => d.targetId || d.fanId;
const key = d => ({ agencyId:d.agencyId, creatorId:d.creatorId, moduleKey:"follow_back", actionType:"FOLLOW_BACK" });
const occupied = (includePaused = true) => ({
  OR: [{ status: { in: ACTIVE_WRITE_WORKFLOW_STATUSES.filter(s => includePaused || s !== "PAUSED") } },
    ...unresolvedDeliveryWhere().OR],
});

// The target index cannot see COMMITTING, RECONCILE_REQUIRED or a legacy
// unknown marker. Check them under the same creator fence as the planner.
function otherTarget(db, delivery, includePaused = true) {
  const fanId = target(delivery);
  return db.automationDelivery.findFirst({
    where: { ...key(delivery), ...(delivery.id ? {id:{not:delivery.id}} : {}), ...occupied(includePaused),
      AND:[{OR:[{targetId:fanId},{targetId:null,fanId}]}] },
    select: SELECT,
  });
}
async function lockOwner(db, d) {
  const [candidate] = await db.$queryRawUnsafe(
    'SELECT "id","agencyId","creatorId","fanId","generation","latestDeliveryId","blocked","ignored" FROM "FollowBackCandidate" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "fanId"=$3 FOR UPDATE',
    d.agencyId, d.creatorId, target(d));
  return candidate;
}

async function ownerReason(db, delivery, candidate) {
  if (!target(delivery)) return "invalid_target";
  // NOD_258 accepts a solitary historic failure before candidate import.
  // Actual execution still requires the candidate and authoritative facts.
  if (!candidate) return null;
  const observation = await observeCandidateClaim(db, delivery, candidate);
  if (!observation.permitted) return "stale_candidate";
  return candidate.blocked ? "blocked" : candidate.ignored ? "ignored" : null;
}

async function retryDecision(db, delivery) {
  const owner = target(delivery) ? await lockOwner(db, delivery) : null;
  const reason = await ownerReason(db, delivery, owner);
  if (reason) return reason;
  return await otherTarget(db,delivery) ? "active_delivery" : null;
}

// A second effect must never be executed to release the first one. Only a
// still-current plan may wait. Its revision and the original receipt are kept.
function conflictDecision(reason, predecessor) {
  if (reason) return reason;
  if (!predecessor) return null;
  return predecessor.status === "COMMITTING" || deliveryRequiresReconciliation(predecessor)
    ? WAIT : "active_delivery";
}

async function applyConflicts(db, decisions) {
  if (!decisions.length) return [];
  const result = await db.$queryRawUnsafe(`WITH choices AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS c(id text, code text, blocker text, status text, rev int, recovery boolean)
    ) UPDATE "AutomationDelivery" d SET
      status=CASE WHEN c.code=$2 THEN 'PAUSED' ELSE 'SKIPPED' END,
      "controlPausedFrom"=CASE WHEN c.code=$2 THEN COALESCE(d."controlPausedFrom",d.status) END,
      "failureCode"=CASE WHEN c.recovery AND c.blocker IS NULL THEN 'control_outcome_recovery' ELSE c.code END, "lastError"=c.code,
      "failureCategory"=CASE WHEN c.recovery THEN 'OUTCOME_UNKNOWN_RECONCILE' ELSE d."failureCategory" END,
      "finishedAt"=CASE WHEN c.code<>$2 THEN clock_timestamp() AT TIME ZONE 'UTC' END,
      "leaseRevision"=d."leaseRevision"+1,"updatedAt"=clock_timestamp() AT TIME ZONE 'UTC',
      result=CASE WHEN c.code=$2 THEN COALESCE(d.result,'{}'::jsonb)||jsonb_build_object('followBackWaitFor',c.blocker)
        ||CASE WHEN c.recovery THEN jsonb_build_object('outcomeState','RECONCILE_REQUIRED') ELSE '{}'::jsonb END ELSE d.result END
    FROM choices c WHERE d.id=c.id AND d.status=c.status AND d."leaseRevision"=c.rev
      AND d."originKind"='AUTOMATION' AND d."moduleKey"='follow_back' AND d."actionType"='FOLLOW_BACK'
    RETURNING d.id,d."agencyId",d."creatorId",d."moduleKey",d."actionType",d."targetId",d."fanId",
      d.generation,d.status,d."failureCode",d."leaseRevision"`,JSON.stringify(decisions),WAIT);
  if (result.length !== decisions.length) throw new CandidateClaimConflict();
  return result;
}
function choice(d, code, blocker, recovery=false) {
  return {id:d.id,code,blocker:blocker?.id,status:d.status,rev:d.leaseRevision,recovery};
}

// Reconciliation and moving its blocker are indivisible. Checking the old
// lease under a row lock keeps an obsolete claim from changing a live plan.
async function admitReconciliation(db, delivery) {
  await lockAutomationWriteCommitFence({db,agencyId:delivery.agencyId,creatorId:delivery.creatorId});
  const [current] = await db.$queryRawUnsafe(
    'SELECT * FROM "AutomationDelivery" WHERE "agencyId"=$1 AND "creatorId"=$2 AND id=$3 FOR UPDATE',
    delivery.agencyId, delivery.creatorId, delivery.id);
  if (!current || current.status !== delivery.status || current.leaseRevision !== delivery.leaseRevision ||
      current.writeCommitRevision !== delivery.writeCommitRevision || current.generation !== delivery.generation ||
      current.claimUntil != null || !deliveryRequiresReconciliation(current)) throw new CandidateClaimConflict();
  if (!target(current)) return;
  const blockers = await db.automationDelivery.findMany({
    where:{ ...key(current), originKind:"AUTOMATION", id:{not:current.id},
      status:{in:["QUEUED","RETRY_SCHEDULED"]}, OR:[{targetId:target(current)},{targetId:null,fanId:target(current)}] },
  });
  if (!blockers.length) return;
  const owner = await lockOwner(db,current);
  const decisions=[];
  for (const next of blockers) {
    const reason=await ownerReason(db,next,owner);
    // A second historical unknown has its own evidence. Preserve it until
    // the first readback releases the creator lane, regardless of ownership.
    decisions.push(choice(next,deliveryRequiresReconciliation(next) ? WAIT : conflictDecision(reason,current),current));
  }
  const changed=await applyConflicts(db,decisions);
  await require("./automation-control-service").projectControlDeliveryBatch(db,changed);
}

// One bounded lookup for owners and one for competitors per control page.
// Only an exceptional NOD_257 handoff needs a previous-owner observation.
async function partitionResume(db, rows) {
  const follow = rows.filter(isFollowBack);
  if (!follow.length) return {ordinary:rows, changed:[]};
  const ids = follow.map(d=>d.id);
  const owners = await db.$queryRawUnsafe(`SELECT c.id,c."agencyId",c."creatorId",c."fanId",c.generation,
      c."latestDeliveryId",c.blocked,c.ignored FROM "FollowBackCandidate" c
    JOIN "AutomationDelivery" d ON d."agencyId"=c."agencyId" AND d."creatorId"=c."creatorId"
      AND COALESCE(d."targetId",d."fanId")=c."fanId"
    WHERE d.id=ANY($1::text[]) ORDER BY c.id FOR UPDATE OF c`,ids);
  const byTarget = d => JSON.stringify([d.creatorId,target(d)]);
  const candidates = new Map(owners.map(c=>[byTarget(c),c]));
  const siblings = await db.automationDelivery.findMany({
    where:{agencyId:rows[0].agencyId,moduleKey:"follow_back",actionType:"FOLLOW_BACK",...occupied(false),
      creatorId:{in:[...new Set(follow.map(d=>d.creatorId))]},
      AND:[{OR:[{targetId:{in:follow.map(target).filter(Boolean)}},{targetId:null,fanId:{in:follow.map(target).filter(Boolean)}}]}]},
    select:{...SELECT,creatorId:true,fanId:true,targetId:true},
  });
  const busy=new Map();
  for(const d of siblings) {
    if(!busy.has(byTarget(d)) || deliveryRequiresReconciliation(d) || d.status==="COMMITTING") busy.set(byTarget(d),d);
  }
  const decisions=[];
  for (const d of follow) {
    const id=byTarget(d), predecessor=busy.get(id);
    // An exhausted pre-NOD_256 row has no refund proof. Keep its own
    // recovery even if a different receipt has to be reconciled first.
    if (d.attempts>=d.maxAttempts) {
      if (predecessor) decisions.push(choice(d,WAIT,conflictDecision(null,predecessor)===WAIT ? predecessor : null,true));
      else busy.set(id,{...d,failureCategory:"OUTCOME_UNKNOWN_RECONCILE"});
      continue;
    }
    const reason=await ownerReason(db,d,candidates.get(id));
    const code=conflictDecision(reason,predecessor);
    if (code) decisions.push(choice(d,code,predecessor));
    else busy.set(id,d);
  }
  const changed=await applyConflicts(db,decisions);
  const blocked=new Set(changed.map(d=>d.id));
  return {ordinary:rows.filter(d=>!blocked.has(d.id)),changed};
}

// Runs in the exact transaction that settles/expires the original lease.
// No timers, process-local waiters or queued retries of the same effect.
async function settleWaiting(db, prior, status, failureCode, expired = false) {
  if (!isFollowBack(prior) || !target(prior)) return;
  const code=status==="COMPLETED" || failureCode==="already_followed" ? "already_followed" : UNKNOWN;
  const changed=await db.$queryRawUnsafe(`UPDATE "AutomationDelivery" d
    SET status=CASE WHEN d."failureCategory"='OUTCOME_UNKNOWN_RECONCILE' OR d.result->>'outcomeState'='RECONCILE_REQUIRED' THEN 'PAUSED' ELSE 'SKIPPED' END,
      "failureCode"=$5,"lastError"=$5,"updatedAt"=clock_timestamp() AT TIME ZONE 'UTC',
      "finishedAt"=CASE WHEN d."failureCategory"='OUTCOME_UNKNOWN_RECONCILE' OR d.result->>'outcomeState'='RECONCILE_REQUIRED' THEN NULL ELSE clock_timestamp() AT TIME ZONE 'UTC' END,
      "controlPausedFrom"=NULL, "leaseRevision"=d."leaseRevision"+1,
      result=d.result-'followBackWaitFor'
    WHERE d."agencyId"=$1 AND d."creatorId"=$2 AND (d."targetId"=$3 OR (d."targetId" IS NULL AND d."fanId"=$3))
      AND d."moduleKey"='follow_back' AND d."actionType"='FOLLOW_BACK' AND d."originKind"='AUTOMATION'
      AND d.id<>$4 AND ((d.status='PAUSED' AND d."failureCode"=$6 AND d.result->>'followBackWaitFor'=$4)
        OR ($7 AND d.status IN ('QUEUED','RETRY_SCHEDULED','PAUSED')))
    RETURNING d.id,d."agencyId",d."creatorId",d."moduleKey",d."actionType",d."targetId",d."fanId",
      d.generation,d.status,d."failureCode",d."leaseRevision"`,prior.agencyId,prior.creatorId,target(prior),prior.id,code,WAIT,expired);
  if (changed.length) await require("./automation-control-service").projectControlDeliveryBatch(db,changed);
}
module.exports={ WAIT,UNKNOWN,isFollowBack,otherTarget,ownerReason,retryDecision,admitReconciliation,partitionResume,settleWaiting };
