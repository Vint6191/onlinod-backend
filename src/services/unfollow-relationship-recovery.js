"use strict";

// Preflight uncertainty is not an ambiguous external write. Keep its clock,
// evidence and budget with this exact delivery, not in a creator-wide barrier.
const { runDbTransaction } = require("./db-transaction-service");
const { parseFanDate } = require("./fan-date");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { lockSfsDeliveryMutation, readSfsProjectionAuthority } = require("./sfs-mutation-authority-service");
const { followCandidateOwnerWhere } = require("./follow-automation-ownership");
const { isSfsCleanupDelivery } = require("./sfs-constants");
const { readFanCurrent, scheduleFanDataPointRefresh, fanDataPointRefreshDecisionDurable } = require("./fan-data-authority-service");
const { FAILURE_CATEGORIES } = require("./automation-failure-taxonomy");
const UNKNOWN = "FOLLOW_RELATIONSHIP_UNKNOWN";
const WAIT = "FOLLOW_RELATIONSHIP_REFRESH_PENDING";
const EXHAUSTED = "FOLLOW_RELATIONSHIP_RECOVERY_EXHAUSTED";
const DELAYS = [5000,15000];
const WINDOW = 15 * 60000;
const POLL = 30000;
const target = d => d.targetId || d.fanId;
const mandatory = d => isSfsCleanupDelivery(d) || (d.moduleKey === "follow" && d.actionType === "UNFOLLOW_FAN");
const mayClose = d => mandatory(d) && d.status === "FAILED" && d.failureCode === EXHAUSTED
  && d.result?.relationshipRecovery?.phase === "EXHAUSTED";
const scope = d => ({agencyId:d.agencyId,creatorId:d.creatorId});
const identity = d => ({id:d.id,...scope(d),generation:d.generation,leaseRevision:d.leaseRevision,
  writeCommitRevision:d.writeCommitRevision,status:d.status});
function untrustedResult(input) {
  const clean = {...input};
  delete clean.relationshipProof;
  delete clean.relationshipRecovery;
  return clean;
}

async function relationship(db,d) {
  const [fan] = await readFanCurrent(db,{...scope(d),onlyFansUserIds:[target(d)]});
  return fan?.relationship;
}

// Use only field versions that the canonical projector accepted. In particular,
// an older false or expired value left intact by a partial profile is not proof.
function fact(rel, validAt) {
  const edge = rel?.fieldAuthority?.creatorFollowsFan;
  const expiry = rel?.fieldAuthority?.creatorFollowExpiresAt;
  const edgeTime = edge?.observedAt?.getTime();
  const expiryTime = expiry?.observedAt?.getTime();
  const version = item => item?.source === "USER_PROFILE" && validAt(item.observedAt?.getTime());
  const deadline = parseFanDate(rel?.creatorFollowExpiresAt);
  const expired = version(expiry) && deadline && +deadline <= expiryTime;
  // A later renewal wins over the deadline recorded by an earlier read.
  if (expired && !(rel.creatorFollowsFan === true && edgeTime > expiryTime)) return "expired";
  if (version(edge) && typeof rel.creatorFollowsFan === "boolean") return rel.creatorFollowsFan ? "active" : "absent";
  return null;
}
async function rememberObservation(db,d,items,observedAt,acceptedFieldsByFan) {
  if (!mandatory(d)) return;
  const input = items.length === 1 && items[0]?.relationship;
  const rel = await relationship(db,d);
  const basis = fact(rel,ms=>ms===+observedAt);
  const fields = acceptedFieldsByFan?.[target(d)];
  const matched = Array.isArray(fields) && (basis === "expired"
    ? fields.includes("creatorFollowExpiresAt") && +parseFanDate(input?.creatorFollowExpiresAt) === +rel.creatorFollowExpiresAt
    : basis && fields.includes("creatorFollowsFan") && rel.creatorFollowsFan === input?.creatorFollowsFan);
  const proof = {leaseRevision:d.leaseRevision,generation:d.generation,fanId:target(d),
    basis:matched ? basis : "unknown",observedAt:observedAt.toISOString()};
  const change = await db.automationDelivery.updateMany({where:{...identity(d),claimedByDeviceId:d.claimedByDeviceId},
    data:{result:{...d.result,relationshipProof:proof}}});
  if (!change.count) throw Object.assign(new Error("Stale profile observation"),{code:"DELIVERY_LEASE_STALE",status:409});
}
function evidence(d,result) {
  if (result.status === 404 && (
    (d.status === "RUNNING" && result.endpointKey === "users.profile" && result.preflight === true)
    || (d.status === "COMMITTING" && d.writeCommitAt && result.endpointKey === "users.unsubscribe")
  )) return {basis:"404",endpointKey:result.endpointKey,leaseRevision:d.leaseRevision,generation:d.generation,fanId:target(d)};
  const p=d.result?.relationshipProof;
  if (d.status === "RUNNING" && p?.leaseRevision===d.leaseRevision && p.generation===d.generation &&
      p.fanId===target(d) && ["absent","expired"].includes(p.basis)) return p;
  return null;
}
function failurePlan(d,failureCode,now) {
  if (!mandatory(d)) return null;
  const uncertain = failureCode === UNKNOWN && d.status === "RUNNING";
  const state = d.result?.relationshipRecovery || {};
  const cap = isSfsCleanupDelivery(d) && d.attempts>=d.maxAttempts;
  if (!uncertain && !cap) return null;
  const reads = (state.reads || 0) + (uncertain ? 1 : 0);
  const retry = uncertain && state.phase !== "RESUMED" && reads <= DELAYS.length;
  const refresh = uncertain && !retry && state.phase !== "RESUMED";
  const phase = retry ? "READ" : refresh ? "WAIT" : "EXHAUSTED";
  return {code:retry ? UNKNOWN : refresh ? WAIT : EXHAUSTED, retryable:retry || refresh,
    refund:uncertain,delay:retry ? DELAYS[reads-1] : 0,
    state:{phase,reads,lastCause:failureCode,...(refresh ? {
      startedAt:now.toISOString(), deadline:new Date(+now+WINDOW).toISOString(),requests:0,
    } : {})}};
}

// A durable WAIT commits before scheduling. If the server stops between the two,
// maintenance re-enters the same idempotent FanData demand. Polls do not submit
// more work after one durable request. Capacity denial is retried at most twice.
async function recoverOne(db,d,now) {
  const state=d.result?.relationshipRecovery;
  if (state?.phase !== "WAIT" || !mandatory(d)) return false;
  const start=Date.parse(state.startedAt), end=Date.parse(state.deadline);
  const fresh=fact(await relationship(db,d),ms=>ms>start && ms<=+now && ms<=end);
  const expired=!(end>+now);
  const waiting=!fresh && !expired;
  let next={...state};
  if (waiting && !state.scheduled && state.requests<3) {
    next.requests++;
    try {
      const decision = await scheduleFanDataPointRefresh({db,...scope(d),onlyFansUserIds:[target(d)],now,
        reason:"automation_unfollow_relationship",params:{
          consumer:"automation_unfollow_relationship",refreshFields:["creatorFollowsFan"],
          generation:d.generation,sourceDeliveryId:d.id,requestedFreshnessCutoffAt:state.startedAt,
        }});
      next.scheduled=fanDataPointRefreshDecisionDurable(decision);
      next.requestResult=decision.reason || (next.scheduled ? "scheduled" : "unavailable");
    } catch (error) {
      next.requestResult=error?.code==="FAN_DATA_REFRESH_BACKLOG_FULL" ? "capacity" : "schedule_failed";
    }
  }
  return runDbTransaction(db,async tx=>{
    await lockSfsDeliveryMutation(tx,d);
    const owner=isSfsCleanupDelivery(d)
      ? await readSfsProjectionAuthority(tx,d)
      : await tx.followAutomationCandidate.findFirst({where:followCandidateOwnerWhere(d),select:{id:true}});
    const resume=Boolean(fresh && owner);
    const wait=waiting && owner;
    const code=wait ? WAIT : resume ? null : EXHAUSTED;
    next={...next,phase:wait ? "WAIT" : resume ? "RESUMED" : "EXHAUSTED",
      ...(resume ? {basis:fresh} : !wait ? {lastCause:owner ? "observation_timeout" : "stale_candidate"} : {})};
    const changed=await tx.automationDelivery.updateMany({
      where:{...identity(d),failureCode:WAIT,notBefore:d.notBefore},
      data:{status:wait ? "RETRY_SCHEDULED" : resume ? "QUEUED" : "FAILED",failureCode:code,lastError:code,
        leaseRevision:{increment:1},failureCategory:resume ? null : wait ? FAILURE_CATEGORIES.DEFINITE_NO_WRITE_RETRYABLE : FAILURE_CATEGORIES.TERMINAL,
        finishedAt:wait || resume ? null : now,lastCheckedAt:now,notBefore:wait ? new Date(Math.min(end,+now+POLL)) : now,
        result:{...d.result,relationshipRecovery:next,failureCode:code,retryable:Boolean(wait)}}});
    if (!changed.count || wait || !owner) return Boolean(changed.count);
    const args={db:tx,delivery:d,now,retryable:false,failureCode:code};
    if (isSfsCleanupDelivery(d)) {
      const sfs=require("./sfs-service");
      if (resume) await sfs.prepareSfsRetry(args); else await sfs.finalizeSfsFailure(args);
    } else {
      const follow=require("./follow-automation-service");
      if (resume) await follow.prepareFollowAutomationRetry(args); else await follow.finalizeFollowAutomationFailure(args);
    }
    return true;
  });
}
async function processRelationshipRecovery({db,agencyId,creatorId,now=null}) {
  now=now || await dbAuthorityNow({db});
  const rows=await db.automationDelivery.findMany({where:{agencyId,creatorId,originKind:"AUTOMATION",
    status:"RETRY_SCHEDULED",failureCode:WAIT,notBefore:{lte:now}},
    orderBy:[{notBefore:"asc"},{id:"asc"}],take:5});
  let count=0;
  for (const d of rows) if (await recoverOne(db,d,now)) count++;
  return count;
}
async function stopLegacyCleanup(db,d,now) {
  await runDbTransaction(db,async tx=>{
    await lockSfsDeliveryMutation(tx,d);
    const result={...d.result,relationshipRecovery:{phase:"EXHAUSTED",lastCause:d.failureCode || "attempt_limit"}};
    const updated=await tx.automationDelivery.updateMany({
      where:{...identity(d),claimUntil:null,attempts:d.attempts,maxAttempts:d.maxAttempts,notBefore:d.notBefore},
      data:{status:"FAILED",failureCode:EXHAUSTED,failureCategory:FAILURE_CATEGORIES.TERMINAL,
        lastError:EXHAUSTED,leaseRevision:{increment:1},finishedAt:now,lastCheckedAt:now,result}});
    if (updated.count) await require("./sfs-service").finalizeSfsFailure({
      db:tx,delivery:d,retryable:false,failureCode:EXHAUSTED,now});
  });
}
module.exports={mandatory,UNKNOWN,WAIT,EXHAUSTED,mayClose,untrustedResult,rememberObservation,evidence,stopLegacyCleanup,
  failurePlan,recoverOne,processRelationshipRecovery};
