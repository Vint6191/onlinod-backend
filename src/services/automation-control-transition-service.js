"use strict";

// The control flag is authoritative. This table is the persistent work queue
// for projecting it into the delivery and discovery lists, never a second flag.
const { runDbTransaction } = require("./db-transaction-service");
const { lockAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");
const { lockBillingWriteAdmission } = require("./billing-write-admission-service");
const { LIKES_DISCOVERY_JOB_KEY } = require("./likes-constants");
const { SFS_DISCOVERY_JOB_KEY, SFS_TARGET_SCAN_JOB_KEY } = require("./sfs-constants");
const JOB_MODULES = new Map([[LIKES_DISCOVERY_JOB_KEY, "likes"], [SFS_DISCOVERY_JOB_KEY, "sfs"], [SFS_TARGET_SCAN_JOB_KEY, "sfs"]]);
const PAGE = 400;
const followBackTarget = require("./follow-back-target-service");
function presentTransition(row) {
  return row ? {
    id: String(row.id), phase: row.mode, scope: row.moduleKey ? "module" : row.creatorId ? "creator" : "workspace",
    creatorId: row.creatorId, moduleKey: row.moduleKey, processed: row.processed, total: row.total,
  } : null;
}
async function currentTransition(db, agencyId, { creatorId = null, scopeKey = null } = {}) {
  if (!db.automationControlTransition) return null;
  return presentTransition(await db.automationControlTransition.findFirst({
    where: { agencyId, ...(scopeKey ? { scopeKey } : { OR: [{ creatorId: null }, { creatorId }] }) },
    orderBy: { id: scopeKey ? "desc" : "asc" },
  }));
}
async function enqueueControl(db, row) {
  const { agencyId, creatorId, moduleKey, scopeKey } = row;
  return presentTransition(await db.automationControlTransition.create({
    data: { agencyId, creatorId, moduleKey, scopeKey, mode: row.enabled ? "RESUMING" : "PAUSING" },
  }));
}

// A fast OFF -> ON must not revive an unrevoked old lease. Only outstanding
// pauses in this exact ancestry apply. Recovery ignores only the module gate.
async function pausePending(db, { agencyId, creatorId, moduleKey }, recovery = false) {
  if (!db.automationControlTransition) return false;
  return !!await db.automationControlTransition.findFirst({
    where: { agencyId, mode: "PAUSING", OR: [
      { creatorId: null }, { creatorId, moduleKey: null }, ...(!recovery ? [{ creatorId, moduleKey }] : []),
    ] }, select: { id: true },
  });
}
async function admitAutomationJob(db, job) {
  const moduleKey = JOB_MODULES.get(job.jobKey);
  if (!moduleKey) return true;
  const { agencyId, creatorId } = job;
  if (!creatorId) return false;
  // Same transaction and same key as setAutomationControl. Reading the flag
  // before taking the lock would let a stale selection cross a committed OFF.
  await lockBillingWriteAdmission({ db, agencyId });
  await lockAutomationWriteCommitFence({ db, agencyId, creatorId });
  const { getAutomationControlSnapshot } = require("./automation-control-service");
  const control = await getAutomationControlSnapshot({ db, agencyId, creatorId });
  return control.modules[moduleKey].effectiveEnabled && !await pausePending(db, { agencyId, creatorId, moduleKey });
}
const scopeSQL = `d."agencyId"=$1 AND d."originKind"='AUTOMATION'
  AND ($2::text IS NULL OR d."creatorId"=$2)
  AND ($3::text IS NULL OR d."moduleKey"=$3)
  AND COALESCE(d."failureCategory",'')<>'OUTCOME_UNKNOWN_RECONCILE'
  AND UPPER(COALESCE(d.result->>'outcomeState',''))<>'RECONCILE_REQUIRED'`;
const recoverySQL = `((d."moduleKey"='follow' AND d."actionType"='FOLLOW_FAN' AND d.payload->'recovery'='true'::jsonb)
    OR (d."moduleKey"='sfs' AND d."actionType"='SFS_UNFOLLOW_TARGET'))`;
// Current start records the exact lease; no write can occur without a
// subsequent COMMITTING. Older running unfollows may already need refollow.
// Keep those on the existing bounded outcome path, without a refund.
function ambiguousRunningUnfollow(row) {
  return row.moduleKey === "follow" && row.actionType === "UNFOLLOW_FAN" && row.status === "RUNNING"
    && !(row.writeCommitAt == null && row.writeCommitRevision === 0 && row.result?.attemptLeaseRevision === row.leaseRevision);
}
const PAUSE_ELIGIBLE = `FROM "AutomationDelivery" d WHERE ${scopeSQL}
  AND d.status IN ('CLAIMED','RUNNING','QUEUED','RETRY_SCHEDULED')
  AND NOT (d."moduleKey"='follow' AND d."actionType"='UNFOLLOW_FAN' AND d.status='RUNNING'
    AND (d."writeCommitAt" IS NOT NULL OR d."writeCommitRevision"<>0
      OR d.result->'attemptLeaseRevision' IS DISTINCT FROM to_jsonb(d."leaseRevision")))
  AND ($3::text IS NULL OR NOT COALESCE(${recoverySQL},false))`;
const RESUME_ELIGIBLE_DELIVERIES_SQL = `/* automation216_resume_eligible */
  FROM "AutomationDelivery" d
  JOIN "CreatorAccount" c ON c.id=d."creatorId" AND c."agencyId"=d."agencyId" AND c."deletedAt" IS NULL
  LEFT JOIN "AutomationControlState" w ON w."agencyId"=d."agencyId" AND w."scopeKey"='workspace'
  LEFT JOIN "AutomationControlState" cc ON cc."agencyId"=d."agencyId" AND cc."scopeKey"='creator:'||d."creatorId"
  LEFT JOIN "AutomationControlState" m ON m."agencyId"=d."agencyId" AND m."scopeKey"='creator:'||d."creatorId"||':module:'||d."moduleKey"
  WHERE ${scopeSQL} AND d.status='PAUSED'
    AND NOT (d."moduleKey"='follow_back' AND d."failureCode" IS NOT DISTINCT FROM '${followBackTarget.WAIT}'
      AND d.result->>'followBackWaitFor' IS NOT NULL)
    AND d."moduleKey" IN ('follow_back','bumps','likes','follow','sfs')
    AND COALESCE(w.enabled,true) AND COALESCE(cc.enabled,true)
    AND ((m.enabled AND m.settings->'enabled'='true'::jsonb) OR ${recoverySQL})`;
const observed = (rows) => JSON.stringify(rows.map(({id,status,leaseRevision})=>({id,status,leaseRevision})));
const changedColumns = `d.id,d."agencyId",d."creatorId",d."moduleKey",d."actionType",d."targetId",d."fanId",d.generation,
  d.status,d."failureCode",d."leaseRevision",jsonb_build_object('candidateId',d.payload->'candidateId','postId',d.payload->'postId') AS payload`;

async function pauseDeliveriesForControl(db, rows, code, reason) {
  // Rows were locked FOR UPDATE in this transaction. Only pre-commit leases
  // actually claimed for an attempt can refund one. A prior committed attempt
  // is never "undone" by a control command.
  const changed = await db.$queryRawUnsafe(`WITH observed AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS o(id text,status text,"leaseRevision" int)
    ) UPDATE "AutomationDelivery" d SET status='PAUSED',
      "controlPausedFrom"=CASE WHEN d.status='RETRY_SCHEDULED' THEN 'RETRY_SCHEDULED' ELSE 'QUEUED' END,
      attempts=CASE WHEN d.status IN ('CLAIMED','RUNNING') THEN greatest(0,d.attempts-1) ELSE d.attempts END,
      "failureCode"=$2,"lastError"=$3,"claimedByDeviceId"=NULL,"claimedAt"=NULL,"claimUntil"=NULL,
      "leaseTokenHash"=NULL,"leaseRevision"=d."leaseRevision"+1,
      "updatedAt"=clock_timestamp() AT TIME ZONE 'UTC',"lastCheckedAt"=clock_timestamp() AT TIME ZONE 'UTC'
    FROM observed o WHERE d.id=o.id AND d."originKind"='AUTOMATION' AND d."agencyId"=$4 AND d.status=o.status
      AND d."leaseRevision"=o."leaseRevision" RETURNING ${changedColumns}`,observed(rows),code,reason,rows[0].agencyId);
  if (changed.length) await db.$executeRawUnsafe(`DELETE FROM "FanObservationReadLease" l
    USING jsonb_to_recordset($1::jsonb) AS o(id text,"leaseRevision" int)
    WHERE l."deliveryId"=o.id AND l."leaseRevision"=o."leaseRevision"-1`,observed(changed));
  return changed;
}

async function resumeDeliveriesForControl(db, rows) {
  const {ordinary,changed} = await followBackTarget.partitionResume(db,rows);
  if (!ordinary.length) return changed;
  rows=ordinary;
  // Historic PAUSED rows with an exhausted budget have no trustworthy
  // per-lease refund record. Never turn them into unclaimable QUEUED rows.
  const exhausted = `d.attempts>=d."maxAttempts" AND NOT COALESCE(${recoverySQL},false)`;
  const resumed = await db.$queryRawUnsafe(`WITH observed AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS o(id text,"leaseRevision" int)
    ) UPDATE "AutomationDelivery" d SET
      status=CASE WHEN ${exhausted} OR d."controlPausedFrom"='RETRY_SCHEDULED' THEN 'RETRY_SCHEDULED' ELSE 'QUEUED' END,
      "failureCode"=CASE WHEN ${exhausted} THEN 'control_outcome_recovery'
        WHEN d.result->'relationshipRecovery'->>'phase'='WAIT' THEN 'FOLLOW_RELATIONSHIP_REFRESH_PENDING'
        WHEN d.result->'relationshipRecovery'->>'phase'='READ' THEN 'FOLLOW_RELATIONSHIP_UNKNOWN' END,
      "failureCategory"=CASE WHEN ${exhausted} THEN 'OUTCOME_UNKNOWN_RECONCILE' ELSE d."failureCategory" END,
      result=CASE WHEN ${exhausted} THEN coalesce(d.result,'{}'::jsonb)||jsonb_build_object('outcomeState','RECONCILE_REQUIRED') ELSE d.result END,
      "controlPausedFrom"=NULL,"lastError"=NULL,"lastCheckedAt"=clock_timestamp() AT TIME ZONE 'UTC',
      "updatedAt"=clock_timestamp() AT TIME ZONE 'UTC'
    FROM observed o WHERE d.id=o.id AND d."agencyId"=$2 AND d."originKind"='AUTOMATION'
      AND d.status='PAUSED' AND d."leaseRevision"=o."leaseRevision" RETURNING ${changedColumns}`,observed(rows),rows[0].agencyId);
  return changed.concat(resumed);
}
function jobFilter(task) {
  return { agencyId: task.agencyId, ...(task.creatorId ? {creatorId:task.creatorId} : {}),
    jobKey: {in: [...JOB_MODULES].filter(([,key])=>!task.moduleKey||task.moduleKey===key).map(([k])=>k)},
    status: {in:["SCHEDULED","CLAIMED"]} };
}

async function cancelAutomationJobsForControl(db, task, code, reason) {
  const jobs = await db.jobInstance.findMany({where:jobFilter(task),orderBy:{id:"asc"},take:PAGE,
    select:{id:true,agencyId:true,creatorId:true,jobKey:true,params:true,status:true,leaseRevision:true}});
  // A Likes discovery job can own a fan batch with its own version checks.
  // Bound that path independently of the number of cheap SFS jobs.
  const firstProjection = jobs.findIndex(j=>j.jobKey===LIKES_DISCOVERY_JOB_KEY ||
    (j.jobKey===SFS_TARGET_SCAN_JOB_KEY && j.params?.candidateId));
  if(firstProjection>=0) jobs.length=firstProjection || 1;
  if (!jobs.length) return 0;
  const changed = await db.$queryRawUnsafe(`WITH observed AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS o(id text,status text,"leaseRevision" int)
    ) UPDATE "JobInstance" j SET status='CANCELLED',"claimedAt"=NULL,"claimedByDeviceId"=NULL,"leaseUntil"=NULL,
      "leaseTokenHash"=NULL,"workId"=NULL,"leaseRevision"=j."leaseRevision"+1,"completedAt"=clock_timestamp() AT TIME ZONE 'UTC',
      "updatedAt"=clock_timestamp() AT TIME ZONE 'UTC',"lastError"=$2,
      result=jsonb_build_object('controlFailureCode',$3::text,'canceledAt',clock_timestamp())
    FROM observed o WHERE j.id=o.id AND j."agencyId"=$4 AND j.status=o.status AND j."leaseRevision"=o."leaseRevision"
    RETURNING j.id,j."leaseRevision"`,observed(jobs),reason,code,task.agencyId);
  if (!changed.length) return 0;
  await db.$executeRawUnsafe(`DELETE FROM "FanObservationReadLease" l
    USING jsonb_to_recordset($1::jsonb) AS o(id text,"leaseRevision" int)
    WHERE l."jobId"=o.id AND l."leaseRevision"=o."leaseRevision"-1`,observed(changed));
  const ids=new Set(changed.map(r=>r.id));
  for (const job of jobs) if(ids.has(job.id)) {
    await require("./job-result-service").recordJobFailure({db,job,error:reason,terminal:true});
  }
  return changed.length;
}

// Only the oldest transition per agency may run. Reversals are serialized and
// both the checkpoint and the projections commit or roll back as a unit.
async function processAutomationControlBatch({db=require("../prisma"),agencyId=null}={}) {
  let checkpoint;
  return runDbTransaction(db,async tx=>{
    const [task]=await tx.$queryRawUnsafe(`SELECT t.* FROM "AutomationControlTransition" t
      WHERE ($1::text IS NULL OR t."agencyId"=$1) AND t."nextRunAt"<=clock_timestamp() AT TIME ZONE 'UTC'
        AND NOT EXISTS(SELECT 1 FROM "AutomationControlTransition" older WHERE older."agencyId"=t."agencyId" AND older.id<t.id)
      ORDER BY t."nextRunAt",t.id LIMIT 1 FOR UPDATE OF t SKIP LOCKED`,agencyId);
    if (!task) return null;
    checkpoint={id:task.id,processed:task.processed,total:task.total};
    const pause=task.mode==="PAUSING";
    const match=pause ? PAUSE_ELIGIBLE : RESUME_ELIGIBLE_DELIVERIES_SQL;
    const params=[task.agencyId,task.creatorId,task.moduleKey];
    if(task.total===null){
      const [count]=await tx.$queryRawUnsafe(`SELECT count(*)::int AS n ${match}`,...params);
      const total=count.n+(pause ? await tx.jobInstance.count({where:jobFilter(task)}) : 0);
      await tx.automationControlTransition.update({where:{id:task.id},data:{total}});
      return {...presentTransition(task),total};
    }
    await lockBillingWriteAdmission({db:tx,agencyId:task.agencyId});
    await lockAutomationWriteCommitFence({db:tx,agencyId:task.agencyId,creatorId:task.creatorId});
    const code=task.moduleKey?"module_disabled":task.creatorId?"creator_disabled":"workspace_disabled";
    const reason=task.scopeKey+" disabled";
    const rows=await tx.$queryRawUnsafe(`SELECT d.id,d."agencyId",d.status,d."leaseRevision",d."moduleKey",d."actionType",
      d."creatorId",d."originKind",d."targetId",d."fanId",d.generation,d."idempotencyKey",d."createdAt",d.attempts,d."maxAttempts",
      CASE WHEN d."moduleKey"='follow_back' THEN d.payload END AS payload ${match}
      ORDER BY d.id LIMIT ${PAGE} FOR UPDATE OF d`,...params);
    let changed=[],jobs=0;
    if(rows.length){
      changed=pause ? await pauseDeliveriesForControl(tx,rows,code,reason) : await resumeDeliveriesForControl(tx,rows);
      await require("./automation-control-service").projectControlDeliveryBatch(tx,changed);
    }else if(pause) jobs=await cancelAutomationJobsForControl(tx,task,code,reason);
    if(!rows.length && !jobs && !(pause && await tx.jobInstance.findFirst({where:jobFilter(task),select:{id:true}}))){
      await tx.automationControlTransition.delete({where:{id:task.id}});
      return {id:String(task.id),done:true,changedDeliveries:task.changedDeliveries,changedJobs:task.changedJobs};
    }
    const processed=task.processed+changed.length+jobs;
    const [next]=await tx.$queryRawUnsafe(`UPDATE "AutomationControlTransition" SET processed=$1,
      total=GREATEST(total,$1),"changedDeliveries"="changedDeliveries"+$2,"changedJobs"="changedJobs"+$3,
      "nextRunAt"=clock_timestamp() AT TIME ZONE 'UTC' WHERE id=$4 RETURNING *`,processed,changed.length,jobs,task.id);
    return presentTransition(next);
  },{timeout:12000}).catch(async error=>{
    // A failing agency must not starve unrelated agencies. A concurrent
    // worker that already advanced the checkpoint retains its own schedule.
    if (checkpoint) await db.$executeRawUnsafe(`UPDATE "AutomationControlTransition"
      SET "nextRunAt"=(clock_timestamp() AT TIME ZONE 'UTC')+interval '5 seconds'
      WHERE id=$1 AND processed=$2 AND total IS NOT DISTINCT FROM $3::int`,
      checkpoint.id,checkpoint.processed,checkpoint.total).catch(()=>{});
    throw error;
  });
}

// No Desktop heartbeat or claim is needed. Visit one scoped creator per tick,
// advancing even when a pause owns a row or one creator needs intervention.
// A restart can safely repeat a page: the existing sweep rechecks each CAS.
async function processAutomationLeaseBatch({db, after=null, onScope=()=>{}}) {
  const { MAX_RECONCILIATION_WAIT_MS } = require("./automation-outcome-contract");
  const now = await require("./automation-status-service").serverTime(db);
  const cutoff = new Date(+now - MAX_RECONCILIATION_WAIT_MS);
  const scope = await db.automationDelivery.findFirst({
    where: {
      originKind:"AUTOMATION",
      OR: [
        {status:{in:["CLAIMED","RUNNING","COMMITTING"]}, OR:[{claimUntil:null},{claimUntil:{lte:now}}]},
        {status:"RETRY_SCHEDULED",failureCode:"FOLLOW_RELATIONSHIP_REFRESH_PENDING",notBefore:{lte:now}},
        {status:"RECONCILE_REQUIRED",claimUntil:null,
          OR:[{writeCommitAt:{lte:cutoff}},{writeCommitAt:null,updatedAt:{lte:cutoff}}]},
      ],
      ...(after ? {AND:[{OR:[{agencyId:{gt:after.agencyId}},
        {agencyId:after.agencyId,creatorId:{gt:after.creatorId}}]}]} : {}),
    },
    select:{agencyId:true,creatorId:true},orderBy:[{agencyId:"asc"},{creatorId:"asc"}],
  });
  onScope(scope);
  if (!scope) return {changed:0,scope:null};
  const changed = await require("./automation-action-delivery-service").sweepExpiredAutomationLeases({
    db, now, agencyId:scope.agencyId, creatorIds:[scope.creatorId], leaseMaintenance:true,
  });
  const recovered=await require("./unfollow-relationship-recovery").processRelationshipRecovery({db,now,...scope});
  return {changed:changed+recovered,scope};
}

function startAutomationControlWorker({db, onError}) {
  let leaseTimer=null, leaseBusy=null, after=null;
  const scheduleLease=ms=>{if(!stopped){leaseTimer=setTimeout(leaseTick,ms);leaseTimer.unref?.();}};
  function leaseTick(){
    if(stopped)return;
    const wrapped=Boolean(after);
    leaseBusy=processAutomationLeaseBatch({db,after,onScope:scope=>{after=scope;}})
      .then(r=>scheduleLease(r.scope || wrapped ? 2000 : 30000),e=>{scheduleLease(30000);onError(e)});
  }
  let stopped=false,timer=null,busy=null;
  const schedule=ms=>{if(!stopped){timer=setTimeout(tick,ms);timer.unref?.();}};
  function tick(){
    if(stopped)return;
    busy=processAutomationControlBatch({db}).then(r=>schedule(r?20:2000),e=>{schedule(2000);onError(e)});
  }
  schedule(1000);
  scheduleLease(15000);
  return async()=>{stopped=true;clearTimeout(timer);clearTimeout(leaseTimer);await Promise.all([busy,leaseBusy]);};
}
module.exports={ambiguousRunningUnfollow,currentTransition,enqueueControl,pausePending,admitAutomationJob,RESUME_ELIGIBLE_DELIVERIES_SQL,
  processAutomationControlBatch,processAutomationLeaseBatch,startAutomationControlWorker};
