"use strict";

const { CAPABILITY_FUTURE_SKEW_TOLERANCE_MS } = require("./capability-freshness-authority-service");
const RESERVE_MS = 120_000;

// A reservation is a right to use a backlog seat. The JobInstance remains the
// durable demand even when it temporarily loses this right. In particular a
// second request, an update of priority and a restart never renew an offline
// reservation. No sweep or clock on the requesting device is needed here.
async function readDemand(db, creatorId, agencyId) {
  const rows = await db.$queryRawUnsafe(`
    WITH clock AS MATERIALIZED (
      SELECT clock_timestamp() AT TIME ZONE 'UTC' AS at
    ), pending AS MATERIALIZED (
      SELECT j."agencyId", j."creatorId", j."scheduledAt",
        j."status" = 'CLAIMED' AS live,
        CASE
          WHEN j."status" = 'SCHEDULED' THEN
            LEAST(j."scheduledAt",j."createdAt") > c.at - $3::int * interval '1 millisecond'
            OR EXISTS (
              SELECT 1 FROM "DeviceCreatorBinding" b
              JOIN "WorkerDevice" d ON d."id"=b."deviceId" AND d."agencyId"=b."agencyId"
              JOIN "CreatorAccount" a ON a.id=b."creatorId" AND a."agencyId"=b."agencyId"
              WHERE b."agencyId"=j."agencyId" AND b."creatorId"=j."creatorId"
                AND a."deletedAt" IS NULL AND a."status"='READY'
                AND b."status"='ACTIVE' AND b."sessionReadReady"
                AND b."lastSeenAt" > c.at - $3::int * interval '1 millisecond'
                AND b."lastSeenAt" <= c.at + $4::int * interval '1 millisecond'
                AND d."lastSeenAt" BETWEEN c.at - interval '5 minutes'
                                      AND c.at + $4::int * interval '1 millisecond'
            )
          WHEN j."status" = 'PUBLISHING' THEN j."updatedAt" > c.at - $3::int * interval '1 millisecond'
          ELSE false END AS waiting
      FROM "JobInstance" j CROSS JOIN clock c
      JOIN "CreatorAccount" owner ON owner.id=j."creatorId" AND owner."agencyId"=j."agencyId"
      JOIN "Agency" org ON org.id=owner."agencyId"
      WHERE j."jobKey"='fan_data_point_refresh'
        AND owner."deletedAt" IS NULL AND org."deletedAt" IS NULL
        AND j."status" IN ('SCHEDULED','CLAIMED','PUBLISHING')
        AND (j."status"<>'CLAIMED' OR j."leaseUntil">c.at)
    ), grouped AS (
      SELECT "agencyId", COUNT(*) AS stored, COUNT(*) FILTER (WHERE live) AS live,
        COUNT(*) FILTER (WHERE waiting) AS waiting, MIN("scheduledAt") FILTER (WHERE waiting) AS oldest
      FROM pending GROUP BY "agencyId"
    ), target AS (
      SELECT COALESCE($2::text,(SELECT a."agencyId" FROM "CreatorAccount" a WHERE a.id=$1::text)) AS agency
    )
    SELECT (SELECT agency FROM target) AS agency,
      (SELECT COUNT(*) FROM pending WHERE live OR waiting) AS "pendingGlobal",
      (SELECT COUNT(*) FROM pending WHERE "creatorId"=$1::text) AS "pendingCreator",
      COALESCE((SELECT stored FROM grouped WHERE "agencyId"=(SELECT agency FROM target)),0) AS "pendingAgency",
      (SELECT jsonb_agg(jsonb_build_object('agency',g."agencyId",'live',g.live,'waiting',g.waiting)
                       ORDER BY t."lastGrantAt" ASC NULLS FIRST, g.oldest, g."agencyId")
       FROM grouped g LEFT JOIN "JobCapacityTurn" t ON t.kind='fan' AND t."agencyId"=g."agencyId"
       WHERE g.live+g.waiting>0) AS owners
  `, creatorId, agencyId || null, RESERVE_MS, CAPABILITY_FUTURE_SKEW_TOLERANCE_MS);
  return Array.isArray(rows) ? rows[0] : rows;
}

// Equal shares with borrowing. Each participant gets one seat per round up
// to its demand. Thus G/N and the remainder are redistributed automatically
// when a participant needs less. Active grants cannot be revoked. The SQL
// order gives the rotating remainder to the least recently served agencies.
function allocate(owners, limit, agency) {
  let remaining = limit;
  const allocations = owners.map(owner => {
    remaining -= owner.live;
    return { ...owner, seats: owner.live };
  });
  for (let round = 1; round <= limit && remaining > 0; round++) {
    let outstanding = false;
    for (const owner of allocations) {
      if (owner.waiting === 0) continue;
      if (owner.seats < round) {
        owner.seats++;
        owner.waiting--;
        if (--remaining === 0) break;
      }
      if (owner.waiting > 0) outstanding = true;
    }
    if (!outstanding) break;
  }
  return allocations.find(owner => owner.agency === agency)?.seats || 0;
}

async function reservationAdmission(db, creatorId, agencyId, limit, perCreator) {
  const row = await readDemand(db, creatorId, agencyId);
  const count = Number(row?.pendingGlobal ?? row?.pendingglobal);
  const pendingCreator = Number(row?.pendingCreator ?? row?.pendingcreator);
  const pendingAgency = Number(row?.pendingAgency ?? 0);
  const pendingGlobal = Number.isFinite(count) ? Math.min(limit, count) : limit;
  const creatorFull = !Number.isFinite(pendingCreator) || pendingCreator >= perCreator;
  const agencyFull = !Number.isFinite(pendingAgency) || pendingAgency >= limit;
  let reservedAgency = 0;
  let globalFull = pendingGlobal >= limit;
  if (row?.agency && Array.isArray(row.owners)) {
    const owners = row.owners;
    const own = owners.find(group => group.agency === row.agency);
    reservedAgency = allocate(owners, limit, row.agency);
    if (globalFull && !creatorFull && !agencyFull) {
      // Model the requested seat before deciding. A borrower can yield a
      // reservation immediately, but its checkpoint and identity stay intact.
      const contender = own || { agency: row.agency, live: 0, waiting: 0 };
      if (!own) owners.push(contender);
      contender.waiting++;
      const granted = allocate(owners, limit, row.agency);
      const fullyLeased = owners.reduce((n, group) => n + group.live, 0) >= limit;
      // When N exceeds G, allow one durable waiter to join the rotation.
      // Keeping it outside the G reserved seats prevents every extra tenant
      // from using a whole second queue while all slots are taken.
      const firstWaiter = pendingAgency === 0 && owners.length > limit && !fullyLeased;
      globalFull = granted < contender.live + contender.waiting && !firstWaiter;
    }
  }
  return {
    available: !creatorFull && !agencyFull && !globalFull,
    globalFull, creatorFull, agencyFull, pendingGlobal, pendingAgency, reservedAgency,
    pendingCreator: Number.isFinite(pendingCreator) ? pendingCreator : perCreator,
  };
}

// Caller holds the scheduling and active admission locks, checks active fair
// shares first, and CASes this same scheduled row. A winning claimant may
// exchange a virtual queued seat. Never displace a live lease or charge an
// additional pending job. G is at least the active cap by construction.
function allowReservedClaim(db, candidate, activeGlobal) {
  const { FAN_DATA_REFRESH_MAX_PENDING_JOBS } = require("./provider-capacity-authority-service");
  return candidate?.status === "SCHEDULED" && candidate.jobKey === "fan_data_point_refresh"
    && Number.isInteger(activeGlobal) && activeGlobal >= 0 && activeGlobal < FAN_DATA_REFRESH_MAX_PENDING_JOBS;
}

module.exports = { RESERVE_MS, reservationAdmission, allowReservedClaim };
