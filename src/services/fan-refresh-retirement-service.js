"use strict";

const { runDbTransaction } = require("./db-transaction-service");

const { currentCommitContext, prepareCommit } = require("./db-commit-kernel");

// FOR UPDATE waits for producers, but a Serializable retirement cannot see a
// *new* job/demand/signal inserted after its snapshot. Advance a dedicated
// consumer cursor on both sides. PostgreSQL either exposes all committed jobs
// to retirement or rejects its stale snapshot with a serialization conflict.
// This key has no scan position and never changes a subscriber cursor.
const published = new WeakMap();
async function fenceRefreshWrites(tx, creatorId) {
  if (!tx?.fanConsumerCursor) return;
  await tx.$executeRawUnsafe(`
    INSERT INTO "FanConsumerCursor" ("agencyId","creatorId","consumerKey","runId","updatedAt")
    SELECT "agencyId",id,'fan-refresh-queue:v1',pg_current_xact_id()::text,CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
      FROM "CreatorAccount" WHERE id=$1
    ON CONFLICT ("creatorId","consumerKey") DO UPDATE
    SET "runId"=EXCLUDED."runId","updatedAt"=EXCLUDED."updatedAt"`, creatorId);
}

// One write per creator per root commit, after domain locks. No write on
// capacity checks, duplicate coverage reads, polling or empty promotions.
async function publishRefreshWrite(tx, creatorId) {
  if (!tx?.fanConsumerCursor) return;
  const context = currentCommitContext();
  if (context?.tx !== tx) return fenceRefreshWrites(tx, creatorId);
  let ids = published.get(context);
  if (!ids) {
    ids = new Set();
    published.set(context, ids);
    prepareCommit(context, "fan-refresh-queue:v1", async () => {
      for (const id of [...ids].sort()) await fenceRefreshWrites(tx, id);
    }, () => published.delete(context));
  }
  ids.add(creatorId);
}

// Producers take this before creating or rebinding debt. Retirement and the
// destructive worker take FOR UPDATE on the very same creator. Claims alone
// grant no right to publish work after a change of lifecycle.
async function lockRefreshCreator(db, creatorId, agencyId = null, { tryPromotion = false } = {}) {
  if (!db?.creatorAccount?.findFirst) return true; // in-memory queue adapters
  if (typeof db.$queryRawUnsafe !== "function") {
    return Boolean(await db.creatorAccount.findFirst({ where: {
      id: creatorId, ...(agencyId ? { agencyId } : {}), deletedAt: null, agency: { deletedAt: null },
    }, select: { id: true } }));
  }
  const liveCreator = `
    SELECT c.id FROM "CreatorAccount" c JOIN "Agency" a ON a.id=c."agencyId"
    WHERE c.id=$1 AND ($2::text IS NULL OR c."agencyId"=$2)
      AND c."deletedAt" IS NULL AND a."deletedAt" IS NULL
    FOR KEY SHARE OF c`;
  if (tryPromotion) {
    // Never wait for Campaign while holding a weaker lifecycle lock. Its
    // current owner may be entering retirement and requesting FOR UPDATE.
    const key = require("./campaign-transaction-lock-service").campaignTransactionLockKey(creatorId);
    const [owner] = await db.$queryRawUnsafe(`
      SELECT pg_try_advisory_xact_lock(hashtext($3)) AS held
      FROM (${liveCreator} SKIP LOCKED) AS eligible`, creatorId, agencyId, key);
    return owner?.held === true;
  }
  const rows = await db.$queryRawUnsafe(liveCreator, creatorId, agencyId);
  return rows.length === 1;
}

// The caller owns the creator lifecycle lock. Keep the demand and all FKs to
// historical Work. Never advance satisfiedRevision to simulate observation.
// Mention lastRequestedAt unchanged to dirty its existing capacity projection.
async function closeRetiredFanRefresh(tx, agencyId, creatorId, limit = null) {
  const signals = await tx.$executeRawUnsafe(`
    DELETE FROM "CampaignFanRefreshPromotionSignal" WHERE "agencyId"=$1 AND "creatorId"=$2`,
    agencyId, creatorId);
  if (limit != null && signals >= limit) return signals;
  const demands = await tx.$executeRawUnsafe(`
    UPDATE "CreatorFanRefreshDemand" SET
      "status"='CANCELLED', "lastOutcome"='CREATOR_RETIRED',
      "activeRefreshJobId"=NULL, "activeRefreshRevision"=NULL,
      "retryAttempts"=0, "nextRetryAt"=NULL, "quarantinedAt"=NULL,
      "lastRequestedAt"="lastRequestedAt", "updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    WHERE id IN (
      SELECT id FROM "CreatorFanRefreshDemand"
      WHERE "agencyId"=$1 AND "creatorId"=$2 AND "status" IN ('QUEUED','FAILED')
      ORDER BY id LIMIT $3::int FOR UPDATE
    ) AND "status" IN ('QUEUED','FAILED')`, agencyId, creatorId, limit == null ? null : limit-signals);
  return signals + demands;
}

// One retired creator at a time. A full page keeps the preceding cursor, so
// restart, re-entry and a concurrent HARD deletion all converge. Waiting for
// the lifecycle lock is bounded by the maintenance commit's timeout. SKIP
// LOCKED here would permanently lose work behind a completed one-shot cursor.
async function repairRetiredFanRefreshBatch({ db, cursor = "", limit = 100 }) {
  const after = typeof cursor === "string" ? cursor : "";
  const size = Math.max(1, Math.min(100, Math.floor(Number(limit)) || 100));
  return runDbTransaction(db, async tx => {
    const [creator] = await tx.$queryRawUnsafe(`
      SELECT id,"agencyId" FROM "CreatorAccount"
      WHERE id>$1 AND "deletedAt" IS NOT NULL ORDER BY id LIMIT 1 FOR UPDATE`, after);
    if (!creator) return { cursor: after, processed: 0, done: true };
    const { id, agencyId } = creator;
    await require("./campaign-transaction-lock-service").acquireCampaignTransactionLock(tx, id);
    const jobs = await tx.$executeRawUnsafe(`
      UPDATE "JobInstance" SET "status"='CANCELLED',"leaseUntil"=NULL,"leaseTokenHash"=NULL,
        "claimedAt"=NULL,"claimedByDeviceId"=NULL,"completedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC',
        "updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
      WHERE id IN (
        SELECT id FROM "JobInstance" WHERE "agencyId"=$1 AND "creatorId"=$2
          AND "jobKey"='fan_data_point_refresh' AND "status" IN ('SCHEDULED','CLAIMED','PUBLISHING','PAUSED')
        ORDER BY id LIMIT $3 FOR UPDATE
      )`, agencyId, id, size);
    const processed = jobs + (jobs < size ? await closeRetiredFanRefresh(tx, agencyId, id, size-jobs) : 0);
    return { cursor: processed < size ? id : after, processed, done: false };
  }, { maxWait: 1000, timeout: 2500, lockTimeoutMs: 500, statementTimeoutMs: 1500 });
}

module.exports = { publishRefreshWrite, fenceRefreshWrites, lockRefreshCreator, closeRetiredFanRefresh, repairRetiredFanRefreshBatch };
