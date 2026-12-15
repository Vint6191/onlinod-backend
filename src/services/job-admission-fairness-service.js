"use strict";

// One turn per resource and agency, recorded only after the job CAS succeeds.
// Timestamps come from PostgreSQL. The queue position is never a lease.
async function recordCapacityTurn(db, candidate, claim) {
  if (!candidate.agencyId || typeof db.$executeRawUnsafe !== "function") return;
  let kind;
  if (candidate.jobKey === "fan_data_point_refresh") kind = "fan";
  else if (candidate.jobKey === "fetch_campaigns") {
    const p = claim.params || {};
    if (Number(p.campaignDirectoryReuseVersion || 0) >= 1 && String(p.campaignDirectoryReuseGeneration || "").trim()) return;
    kind = "discovery";
  } else return;
  await db.$executeRawUnsafe(`
    INSERT INTO "JobCapacityTurn" ("kind","agencyId","lastGrantAt")
    VALUES ($1,$2,clock_timestamp() AT TIME ZONE 'UTC')
    ON CONFLICT ("kind","agencyId") DO UPDATE SET "lastGrantAt"=EXCLUDED."lastGrantAt"`,kind,candidate.agencyId);
}

const {CAPABILITY_FUTURE_SKEW_TOLERANCE_MS}=require("./capability-freshness-authority-service");
const {RESERVE_MS}=require("./fan-refresh-reservations");
const {COLLECTION_FUTURE_SKEW_TOLERANCE_MS}=require("./analytics-freshness-policy");

// Allocate the *free* seats in rounds, respecting existing holders. With equal
// demand this is floor(G/N) each, followed by the least recently served.
// An agent over its share keeps all live work, but cannot refill ahead of
// another waiting agent. Vacant shares can be used by any active claimant.
function hasTurn(limit, live, ready, agencyId) {
  if (live.length >= limit) return false;
  const allocated = new Map();
  for (const owner of live) allocated.set(owner,(allocated.get(owner)||0)+1);
  const contenders = new Set(ready);
  contenders.add(agencyId);
  // The candidate needs just one seat. Count the seats preceding that seat
  // in the max-min allocation rather than iterating over all missing places.
  const mine=allocated.get(agencyId)||0;
  let preceding=0, before=true;
  for (const other of contenders) {
    if (other===agencyId) {before=false;continue;}
    const held=allocated.get(other)||0;
    preceding+=Math.max(0,mine-held)+(before && held<=mine?1:0);
  }
  return preceding < limit-live.length;
}

// A lease owner may not be polling for work. A fresh binding is necessary
// but not sufficient forever. New due work has a short opportunity to be
// claimed. Thereafter only a real eligible request renews that interest.
// Keep one timestamp per agency and resource, never a token or a job payload.
async function signalWait(db,kind,agencyId) {
  await db.$executeRawUnsafe(`
    INSERT INTO "JobCapacityTurn" ("kind","agencyId","lastGrantAt")
    VALUES ($1,$2,clock_timestamp() AT TIME ZONE 'UTC')
    ON CONFLICT ("kind","agencyId") DO UPDATE SET "lastGrantAt"=EXCLUDED."lastGrantAt"
    WHERE "JobCapacityTurn"."lastGrantAt" < EXCLUDED."lastGrantAt" - interval '60 seconds'`,
    kind+'-wait',agencyId);
}

async function activeTurn(db,{kind,candidate,live,limit,perCreator=1,initialLimit=0,initial=false, signaled=false}) {
  const agency=candidate.agencyId, fan=kind==='fan';
  const owners=live.map(x=>x.agency);
  const initialOwners=fan?[]:live.filter(x=>x.initial).map(x=>x.agency);
  const wait=async()=>{
    if (!signaled) await signalWait(db,initial?'initial':kind,agency);
    return false;
  };
  if(live.length>=limit || (initial && initialOwners.length>=initialLimit))return wait();
  const blocked=[];
  if (fan) {
    const counts=new Map();
    for(const x of live)counts.set(x.creator,(counts.get(x.creator)||0)+1);
    for(const [id,n] of counts) if(n>=perCreator)blocked.push(id);
  }
  // Use a bounded result. At most limit grants plus limit active agencies
  // can precede a candidate. Binding and WorkerDevice times are DB times.
  const contenders=await db.$queryRawUnsafe(`
    WITH clock AS MATERIALIZED (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS at),
    due AS (
      SELECT j."agencyId" agency, j."nextRunAt" due,
        CASE WHEN $1='fan' THEN 'fan'
             WHEN j.params->>'analyticsSyncKind'='catchup'
              AND j.params->>'reason'='creator_analytics_catchup' THEN 'discovery'
             ELSE 'initial' END AS pool,
        GREATEST(j."nextRunAt", j."createdAt") AS queued
      FROM "JobInstance" j CROSS JOIN clock c
      WHERE j."jobKey"=$2 AND j.status='SCHEDULED' AND j."nextRunAt"<=c.at
        AND j."agencyId"<>$3 AND j."creatorId"<>ALL($4::text[])
        AND ($1='fan' OR NOT (
          COALESCE(j.params->>'campaignDirectoryReuseVersion','') ~ '^[1-9][0-9]*$'
          AND NULLIF(BTRIM(j.params->>'campaignDirectoryReuseGeneration'),'') IS NOT NULL
          AND j.params->>'campaignDirectoryReuseSourceValidationVersion' IS NOT DISTINCT FROM $5))
        AND ($1='fan' OR j.params->'moneyResolutionVersion'='1'::jsonb OR EXISTS (
          SELECT 1 FROM "CreatorFinancialCollectionState" f
          WHERE f."creatorId"=j."creatorId" AND (
           f.status='FAILED' OR (f.status='PARTIAL' AND f."retryAfterAt" IS NULL) OR f."retryAfterAt">c.at
           OR (NULLIF(f."baselineGeneration",'') IS NOT NULL
               AND f."baselineVerifiedAt"<=c.at+$11::int * interval '1 millisecond'
               AND EXISTS (SELECT 1 FROM "CreatorEarningsLedgerProof" e WHERE e."creatorId"=f."creatorId"))
          )))
        AND EXISTS (
          SELECT 1 FROM "DeviceCreatorBinding" b
          JOIN "WorkerDevice" d ON d.id=b."deviceId" AND d."agencyId"=b."agencyId"
          JOIN "CreatorAccount" a ON a.id=b."creatorId" AND a."agencyId"=b."agencyId"
          JOIN "AgencyMember" m ON m."userId"=d."userId" AND m."agencyId"=d."agencyId"
          WHERE m."deletedAt" IS NULL AND m."deactivatedAt" IS NULL
            AND (m.role='OWNER' OR m."roleKey"='owner' OR m."assignedCreators" IS NULL
              OR m."assignedCreators" IN ('null'::jsonb,'"all"'::jsonb)
              OR lower(m."assignedCreators"->>'mode')='all' OR m."assignedCreators"->'all'='true'::jsonb
              OR (jsonb_typeof(m."assignedCreators")='array' AND m."assignedCreators" ? b."creatorId")
              OR coalesce(m."assignedCreators"->'creatorIds',m."assignedCreators"->'ids') ? b."creatorId")
            AND b."agencyId"=j."agencyId" AND b."creatorId"=j."creatorId"
            AND a."deletedAt" IS NULL AND a.status='READY'
            AND EXISTS (SELECT 1 FROM "Agency" org WHERE org.id=a."agencyId" AND org."deletedAt" IS NULL)
            AND b.status='ACTIVE' AND b."sessionReadReady"
            AND b."lastSeenAt" BETWEEN c.at - $6::int * interval '1 millisecond' AND c.at + $7::int * interval '1 millisecond'
            AND d."lastSeenAt" BETWEEN c.at - interval '5 minutes' AND c.at + $7::int * interval '1 millisecond'
        )
    ), waiting AS (
      SELECT agency, pool, MIN(due) AS due FROM due q CROSS JOIN clock c
      LEFT JOIN "JobCapacityTurn" w ON w.kind=q.pool||'-wait' AND w."agencyId"=q.agency
      WHERE greatest(queued,w."lastGrantAt")>c.at - $6::int * interval '1 millisecond'
      GROUP BY agency,pool
      UNION ALL SELECT $3::text,$8::text,$9::timestamp
    ), ranked AS (
      SELECT q.*,t."lastGrantAt",row_number() OVER (
        PARTITION BY q.pool ORDER BY t."lastGrantAt" NULLS FIRST,q.due,q.agency) AS position
      FROM waiting q LEFT JOIN "JobCapacityTurn" t ON t.kind=$1 AND t."agencyId"=q.agency
    )
    SELECT agency,pool FROM ranked WHERE position<=$10::int
    ORDER BY "lastGrantAt" NULLS FIRST,due,agency,pool`,
    kind,candidate.jobKey,agency,blocked,String(require("./campaign-source-validation-authority-service").VERSION),
    RESERVE_MS,CAPABILITY_FUTURE_SKEW_TOLERANCE_MS,initial?'initial':kind,candidate.nextRunAt,2*limit+1,
    COLLECTION_FUTURE_SKEW_TOLERANCE_MS);
  const secondary=contenders.filter(x=>x.pool==='initial').map(x=>x.agency);
  const initialReady=new Set(secondary.filter(id=>hasTurn(initialLimit,initialOwners,secondary,id)));
  if(initial&&!initialReady.has(agency))return wait();
  const ready=contenders.filter(x=>x.pool!=='initial'||initialReady.has(x.agency)).map(x=>x.agency);
  // A truncated list consists exclusively of earlier contenders. New arrivals
  // get a turn when these have been served or their demand has timed out.
  if(!ready.includes(agency) || !hasTurn(limit,owners,ready,agency))return wait();
  return true;
}

module.exports = {recordCapacityTurn,activeTurn,hasTurn};
