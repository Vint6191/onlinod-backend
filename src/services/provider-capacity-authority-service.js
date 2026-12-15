"use strict";

const { lockDbAdvisoryXact } = require("./db-transaction-service");

const FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS = Math.max(1, Math.min(100, Number.parseInt(process.env.FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS || "8", 10) || 8));
const FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS_PER_CREATOR = Math.max(1, Math.min(FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS, Number.parseInt(process.env.FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS_PER_CREATOR || "1", 10) || 1));
const FAN_DATA_REFRESH_CLAIM_LOCK_KEY = "fan-data-refresh-claim-admission-v1";
const FAN_DATA_REFRESH_MAX_PENDING_JOBS = Math.max(FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS, Math.min(500, Number.parseInt(process.env.FAN_DATA_REFRESH_MAX_PENDING_JOBS || "32", 10) || 32));
const FAN_DATA_REFRESH_MAX_PENDING_JOBS_PER_CREATOR = Math.max(FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS_PER_CREATOR, Math.min(FAN_DATA_REFRESH_MAX_PENDING_JOBS, Number.parseInt(process.env.FAN_DATA_REFRESH_MAX_PENDING_JOBS_PER_CREATOR || "4", 10) || 4));
const FAN_DATA_REFRESH_SCHEDULE_LOCK_KEY = "fan-data-refresh-schedule-admission-v1";

function clean(value, max = 180) {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, max) : null;
}

async function fanDataRefreshClaimAvailable(db, creatorId, candidate = null) {
  const scopedCreatorId = clean(creatorId, 180);
  if (!scopedCreatorId || typeof db?.$queryRawUnsafe !== "function" || typeof db?.$executeRawUnsafe !== "function") {
    return { available: true, globalFull: false, creatorFull: false, activeGlobal: 0, activeCreator: 0 };
  }
  await lockDbAdvisoryXact({ db, key: FAN_DATA_REFRESH_CLAIM_LOCK_KEY });
  if (candidate) await lockDbAdvisoryXact({ db, key: FAN_DATA_REFRESH_SCHEDULE_LOCK_KEY });
  const rows = await db.$queryRawUnsafe(`
    SELECT
      COUNT(*)::bigint AS "activeGlobal",
      COUNT(*) FILTER (WHERE "creatorId" = $1)::bigint AS "activeCreator",
      COALESCE(jsonb_agg(jsonb_build_object('agency',"agencyId",'creator',"creatorId")),'[]'::jsonb) AS live,
      min("leaseUntil") AS "firstExpiry",
      EXISTS (SELECT 1 FROM "JobCapacityTurn" WHERE kind='fan-wait' AND "agencyId"=$2::text
        AND "lastGrantAt" > (clock_timestamp() AT TIME ZONE 'UTC') - interval '60 seconds') AS signaled,
      min("leaseUntil") FILTER (WHERE "creatorId"=$1) AS "creatorExpiry"
    FROM "JobInstance" j
    WHERE "jobKey" = 'fan_data_point_refresh'
      AND EXISTS (SELECT 1 FROM "CreatorAccount" c JOIN "Agency" a ON a.id=c."agencyId"
        WHERE c.id=j."creatorId" AND c."agencyId"=j."agencyId" AND c."deletedAt" IS NULL AND a."deletedAt" IS NULL)
      AND "status" = 'CLAIMED'
      AND "leaseUntil" > (SELECT clock_timestamp() AT TIME ZONE 'UTC')
  `, scopedCreatorId, candidate?.agencyId || null);
  const row = Array.isArray(rows) ? rows[0] : rows;
  const activeGlobal = Number(row?.activeGlobal ?? row?.activeglobal ?? 0);
  const activeCreator = Number(row?.activeCreator ?? row?.activecreator ?? 0);
  const globalFull = !Number.isFinite(activeGlobal) || activeGlobal >= FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS;
  const creatorFull = !Number.isFinite(activeCreator) || activeCreator >= FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS_PER_CREATOR;
  const retryAt = creatorFull ? row?.creatorExpiry : globalFull ? row?.firstExpiry : null;
  const agencyFull = Boolean(candidate?.agencyId && !creatorFull && Array.isArray(row?.live) &&
    !await require("./job-admission-fairness-service").activeTurn(db, {
      kind: "fan", candidate, live: row.live, signaled: row.signaled, limit: FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS,
      perCreator: FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS_PER_CREATOR,
    }));
  const reserved = !candidate || globalFull || creatorFull || agencyFull ||
    await require("./fan-refresh-reservations").allowReservedClaim(db, candidate, activeGlobal);
  return {
    available: !globalFull && !creatorFull && !agencyFull && reserved,
    agencyFull: agencyFull || !reserved,
    retryAt: retryAt?.toISOString?.() || null,
    globalFull,
    creatorFull,
    activeGlobal: Number.isFinite(activeGlobal) ? activeGlobal : FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS,
    activeCreator: Number.isFinite(activeCreator) ? activeCreator : FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS_PER_CREATOR,
  };
}

async function fanDataRefreshScheduleAvailable(db, creatorId, agencyId = null) {
  const scopedCreatorId = clean(creatorId, 180);
  if (!scopedCreatorId || typeof db?.$queryRawUnsafe !== "function" || typeof db?.$executeRawUnsafe !== "function") {
    return { available: true, globalFull: false, creatorFull: false, pendingGlobal: 0, pendingCreator: 0 };
  }
  await lockDbAdvisoryXact({ db, key: FAN_DATA_REFRESH_SCHEDULE_LOCK_KEY });
  return require("./fan-refresh-reservations").reservationAdmission(db, scopedCreatorId, clean(agencyId, 180),
    FAN_DATA_REFRESH_MAX_PENDING_JOBS, FAN_DATA_REFRESH_MAX_PENDING_JOBS_PER_CREATOR);
}

module.exports = {
  FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS,
  FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS_PER_CREATOR,
  FAN_DATA_REFRESH_CLAIM_LOCK_KEY,
  FAN_DATA_REFRESH_MAX_PENDING_JOBS,
  FAN_DATA_REFRESH_MAX_PENDING_JOBS_PER_CREATOR,
  FAN_DATA_REFRESH_SCHEDULE_LOCK_KEY,
  fanDataRefreshClaimAvailable,
  fanDataRefreshScheduleAvailable,
};
