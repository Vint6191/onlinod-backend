"use strict";

const { performance } = require("node:perf_hooks");
const { runDbTransaction } = require("./db-transaction-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { lockRefreshCreator } = require("./fan-refresh-retirement-service");

const BACKOFF = Object.freeze([60_000, 120_000, 240_000]);
const MAX_READS = 1 + BACKOFF.length;
const WATCHDOG_MS = 300_000;

// One action owns one effect, fan and generation. A replay of its completion
// cannot reopen the budget. The caller owns the action settlement transaction.
async function registerRelationshipRecheck(tx, target) {
  await tx.$executeRawUnsafe(`
    INSERT INTO "FanRelationshipRecheck" ("deliveryId","agencyId","creatorId","fanId",generation)
    VALUES ($1,$2,$3,$4,$5::int) ON CONFLICT ("deliveryId") DO NOTHING`,
    target.deliveryId, target.agencyId, target.creatorId, target.onlyFansUserId, target.generation);
}

// A reservation authorizes a single ordinary read grant. Replaying a lost
// grant response returns its existing lease; a new request cannot read again.
async function authorizeRelationshipRead(tx, job, acquired) {
  const p = job.params;
  if (job.jobKey !== "fan_data_point_refresh" || p.fanIds?.length !== 1) return false;
  const count = await tx.$executeRawUnsafe(`
    UPDATE "FanRelationshipRecheck" SET status='GRANTED'
    WHERE "deliveryId"=$1 AND "agencyId"=$2 AND "creatorId"=$3 AND "fanId"=$4
      AND generation=$5::int AND "jobId"=$6 AND status=$7 AND reads BETWEEN 1 AND $8::int`,
    p.sourceDeliveryId, job.agencyId, job.creatorId, p.fanIds[0], p.generation,
    job.id, acquired.replay ? "GRANTED" : "QUEUED", MAX_READS);
  return count === 1;
}

// The caller owns the row lock throughout the transition.
async function save(tx, row, status, nextRunAt, code = null, jobId = row.jobId, reads = row.reads) {
  await tx.$executeRawUnsafe(`
    UPDATE "FanRelationshipRecheck" SET status=$2, "nextRunAt"=$3::timestamptz,
      "lastCode"=$4, "jobId"=$5, reads=$6::int WHERE "deliveryId"=$1`,
    row.deliveryId, status, nextRunAt, code, jobId, reads);
  return true;
}

async function settle(tx, row, result, now) {
  if (["CONFIRMED", "REUSED"].includes(result?.outcome)) return save(tx, row, "CONFIRMED", null);
  if (result?.jobStatus === "CANCELLED") return save(tx, row, "CANCELLED", null, "FAN_REFRESH_CANCELLED");
  const code = result?.code || "FAN_RELATIONSHIP_NOT_CONFIRMED";
  const exhausted = row.reads >= MAX_READS;
  const at = result?.outcome === "FAILED" ? result.confirmedAt : result?.completedAt || now;
  const retry = exhausted ? null : new Date(Math.max(+at + BACKOFF[row.reads - 1], +(result?.retryAt || 0)));
  // Both consumers see the same deadline, even after a lost progress ACK.
  await tx.$executeRawUnsafe(`
    UPDATE "FanPointReceipt" SET "retryAt"=$3::timestamptz
    WHERE "jobId"=$1 AND "fanId"=$2 AND outcome='FAILED'`, row.jobId, row.fanId, retry);
  return save(tx, row, exhausted ? "EXHAUSTED" : "WAITING", retry, code);
}

// Called after saving the per-fan receipt, in the same transaction. A late
// previous job cannot settle a new grant or restart its backoff.
async function settleRelationshipRead(tx, job) {
  const [row] = await tx.$queryRawUnsafe(`
    SELECT b.*, r.outcome, r.code, r."confirmedAt", r."retryAt"
    FROM "FanRelationshipRecheck" b JOIN "FanPointReceipt" r
      ON r."jobId"=b."jobId" AND r."fanId"=b."fanId"
      AND r."agencyId"=b."agencyId" AND r."creatorId"=b."creatorId"
    WHERE b."deliveryId"=$1 AND b."jobId"=$2 AND b.status IN ('QUEUED','GRANTED')
      AND r.outcome <> 'PENDING' FOR UPDATE OF b`, job.params.sourceDeliveryId, job.id);
  if (row) await settle(tx, row, row, row.confirmedAt);
}

// The provider may have been contacted even when the client disconnected.
// Never grant this same reservation to a second worker. A durable result
// (including an accepted prefix awaiting publication) always wins.
async function interruptRelationshipRead(tx, job, now) {
  const changed = await tx.$executeRawUnsafe(`
    UPDATE "FanPointReceipt" r SET outcome='FAILED', code='FAN_RELATIONSHIP_READ_INTERRUPTED',
      "confirmedAt"=$3::timestamptz
    FROM "FanRelationshipRecheck" b
    WHERE b."deliveryId"=$1 AND b."jobId"=$2 AND b.status='GRANTED'
      AND r."jobId"=b."jobId" AND r."fanId"=b."fanId"
      AND r."agencyId"=b."agencyId" AND r."creatorId"=b."creatorId" AND r.outcome='PENDING'`,
    job.params.sourceDeliveryId, job.id, now);
  if (!changed) return false;
  await settleRelationshipRead(tx, job);
  return true;
}

async function dispatch(tx, item) {
  const live = await lockRefreshCreator(tx, item.creatorId, item.agencyId);
  const [row] = await tx.$queryRawUnsafe(`
    SELECT * FROM "FanRelationshipRecheck"
    WHERE "deliveryId"=$1 AND "nextRunAt"<=clock_timestamp() FOR UPDATE SKIP LOCKED`, item.deliveryId);
  if (!row) return false;
  if (!live) return save(tx, row, "CANCELLED", null, "CREATOR_RETIRED");
  const now = await dbAuthorityNow({ db: tx });
  if (["QUEUED", "GRANTED"].includes(row.status)) {
    const [result] = await tx.$queryRawUnsafe(`
      SELECT j.status AS "jobStatus", j."completedAt", r.outcome, r.code, r."confirmedAt", r."retryAt"
      FROM "JobInstance" j LEFT JOIN "FanPointReceipt" r
        ON r."jobId"=j.id AND r."fanId"=$2 AND r."agencyId"=j."agencyId" AND r."creatorId"=j."creatorId"
      WHERE j.id=$1 AND j."agencyId"=$3 AND j."creatorId"=$4`,
      row.jobId, row.fanId, row.agencyId, row.creatorId);
    if (["SCHEDULED", "CLAIMED", "PUBLISHING"].includes(result?.jobStatus)
        && (!result.outcome || result.outcome === "PENDING")) {
      return save(tx, row, row.status, new Date(+now + WATCHDOG_MS), row.lastCode);
    }
    return settle(tx, row, result, now);
  }
  const delivery = await tx.automationDelivery.findUnique({ where: { id: row.deliveryId } });
  const request = require("./automation-action-delivery-service").relationshipEffectRefreshRequest(delivery);
  if (!request || request.creatorId !== row.creatorId || request.agencyId !== row.agencyId
      || request.onlyFansUserIds[0] !== row.fanId || request.params.generation !== row.generation) {
    return save(tx, row, "CANCELLED", null, "FAN_EFFECT_SUPERSEDED");
  }
  const fan = await tx.creatorFan.findUnique({
    where: { creatorId_onlyFansUserId: { creatorId: row.creatorId, onlyFansUserId: row.fanId } },
    select: { relationshipCurrent: true },
  });
  if (require("./fan-data-batch-authority").relationshipEffectCovered(
    fan?.relationshipCurrent, request.params.effectCausalUpperAt, now)) {
    return save(tx, row, "CONFIRMED", null);
  }
  if (row.reads >= MAX_READS) return save(tx, row, "EXHAUSTED", null, row.lastCode);

  // Scheduling, reservation, claim and the creator read gate are shared with
  // all FanData work. A capacity refusal spends no read.
  let decision;
  try {
    decision = await require("./fan-data-authority-service").scheduleFanDataPointRefresh({ ...request, db: tx });
  } catch (error) {
    if (error.code !== "FAN_DATA_REFRESH_BACKLOG_FULL") throw error;
    return save(tx, row, row.status, new Date(+now + 30_000), error.code);
  }
  if (decision.refreshScheduled && decision.jobId) {
    return save(tx, row, "QUEUED", new Date(+now + WATCHDOG_MS), null, decision.jobId, row.reads + 1);
  }
  if (decision.reason === "recently_done" && decision.outcomes?.[0]?.coverage === "CONFIRMED") {
    return save(tx, row, "CONFIRMED", null);
  }
  return save(tx, row, row.status, decision.retryAt ? new Date(decision.retryAt) : new Date(+now + 30_000), decision.reason);
}

async function maintainRelationshipRechecks({ db, deliveryId = null, limit = 5, maxRuntimeMs = 1500 }) {
  const started = performance.now();
  const due = await db.$queryRawUnsafe(`
    SELECT "agencyId","creatorId","deliveryId" FROM "FanRelationshipRecheck"
    WHERE "nextRunAt"<=statement_timestamp() AND ($1::text IS NULL OR "deliveryId"=$1)
    ORDER BY "nextRunAt","deliveryId" LIMIT $2::int`, deliveryId, Math.max(1, Math.min(limit, 5)));
  let count = 0;
  for (const item of due) {
    if (performance.now() - started >= maxRuntimeMs) break;
    if (await runDbTransaction(db, tx => dispatch(tx, item))) count++;
  }
  return count;
}

module.exports = {
  BACKOFF, MAX_READS,
  registerRelationshipRecheck, authorizeRelationshipRead, settleRelationshipRead,
  interruptRelationshipRead, maintainRelationshipRechecks,
};
